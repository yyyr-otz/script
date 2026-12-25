#!/usr/bin/env bash
set -euo pipefail

TARGET="${1:-all}"
FORCE_UPDATE="${FORCE_UPDATE:-false}"
PLATFORMS=("linux-amd64" "linux-arm64")
LOCAL_CONFIG="release.json"
UPDATED_COUNT=0
MAX_WEBDAV_JOBS=5       # WebDAV 并发传输连接数
MAX_RULES_JOBS="${MAX_RULES_JOBS:-5}"  # rules 规则文件并发下载上限（防 GitHub/Fastly 503 限流）
WEBDAV_FAILED=false     # 标记 WebDAV 推送是否有失败项
WEBDAV_ONLINE=false     # 标记本次启动时 NAS WebDAV 是否可达

# 初始化临时状态目录
mkdir -p dist/linux-amd64 dist/linux-arm64 dist/rules dist/.versions dist/.webdav_reports dist/.sha256_updates dist/.rules_changed
rm -f dist/.upload_amd64 dist/.upload_arm64

# ==================== WebDAV 认证与配置载入 ====================
WEBDAV_AUTH="${WEBDAV_AUTH:-${WEBDAV_CONFIG:-}}"
WEBDAV_ENABLED=false
WEBDAV_URL=""
WEBDAV_USER=""
WEBDAV_PASS=""
WEBDAV_FILE="release.json"
WEBDAV_DIR="/root/"

if [[ -n "$WEBDAV_AUTH" ]] && jq empty <<< "$WEBDAV_AUTH" 2>/dev/null; then
  WEBDAV_URL=$(jq -r '.url // .webdav.url // empty' <<< "$WEBDAV_AUTH")
  WEBDAV_USER=$(jq -r '.username // .user // .webdav.username // empty' <<< "$WEBDAV_AUTH")
  WEBDAV_PASS=$(jq -r '.password // .pass // .webdav.password // empty' <<< "$WEBDAV_AUTH")
  WEBDAV_FILE=$(jq -r '.file // .filename // "release.json"' <<< "$WEBDAV_AUTH")
  WEBDAV_DIR=$(jq -r '.dir // "/root/"' <<< "$WEBDAV_AUTH")

  if [[ -n "$WEBDAV_URL" && -n "$WEBDAV_USER" && -n "$WEBDAV_PASS" ]]; then
    WEBDAV_ENABLED=true
  fi
fi

# 解析 WebDAV 完整 URL（将 /root 视为 WebDAV 根目录）
resolve_webdav_url() {
  local raw_dir="$1"
  local file="$2"

  local base="${WEBDAV_URL%/}"
  local path="${raw_dir#/}"
  path="${path%/}"

  if [[ "$path" == "root" ]]; then
    path=""
  elif [[ "$path" == root/* ]]; then
    path="${path#root/}"
  fi

  if [[ -n "$path" ]]; then
    echo "${base}/${path}/${file}"
  else
    echo "${base}/${file}"
  fi
}

# 并发异步上传单个文件到 WebDAV 并记录测速指标与任务归属
upload_to_webdav_async() {
  local local_file="$1"
  local raw_dir="$2"
  local target_file="$3"
  local owner_task="${4:-system}"
  local sha_key="${5:-}"

  if [[ ! -f "$local_file" ]]; then
    return 0
  fi

  local target_url
  target_url=$(resolve_webdav_url "$raw_dir" "$target_file")

  (
    local file_name file_size result time_total speed_bytes speed_mb status
    file_name=$(basename "$local_file")
    file_size=$(du -h "$local_file" 2>/dev/null | cut -f1 || echo "0B")

    result=$(curl -s -f \
      --http1.1 \
      --retry 3 \
      --retry-delay 5 \
      --connect-timeout 15 \
      --max-time 300 \
      -u "${WEBDAV_USER}:${WEBDAV_PASS}" \
      -T "${local_file}" \
      "${target_url}" \
      -w "TIME:%{time_total}|SPEED:%{speed_upload}" 2>&1) && status="SUCCESS" || status="FAILED"

    time_total=$(echo "$result" | grep -o 'TIME:[^|]*' | cut -d: -f2 || echo "0.0")
    speed_bytes=$(echo "$result" | grep -o 'SPEED:.*' | cut -d: -f2 || echo "0")
    speed_mb=$(awk "BEGIN {printf \"%.2f\", ${speed_bytes:-0}/1024/1024}")

    local log_id="${RANDOM}_$(date +%s%N)"
    echo "${file_name}|${file_size}|${time_total}|${speed_mb}|${status}|${raw_dir}|${owner_task}|${sha_key}" > "dist/.webdav_reports/${log_id}.log"
  ) &

  while (( $(jobs -r -p | wc -l) >= MAX_WEBDAV_JOBS )); do
    sleep 0.05
  done
}

# 打印美化的传输测速报表（同时设置全局失败标志）
print_webdav_summary() {
  local reports=(dist/.webdav_reports/*.log)
  if [[ ! -e "${reports[0]}" ]]; then
    return 0
  fi

  echo ""
  echo "================================================================================================"
  echo "                                    NAS WebDAV 传输报告                                         "
  echo "================================================================================================"
  printf "%-8s %-30s %-10s %-10s %-14s %-25s\n" "状态" "文件名" "大小" "耗时" "平均速度" "目标路径"
  echo "------------------------------------------------------------------------------------------------"

  local total_count=0
  local success_count=0
  local fail_count=0

  for r in dist/.webdav_reports/*.log; do
    [[ -f "$r" ]] || continue
    local line
    line=$(cat "$r")
    IFS='|' read -r fname fsize ftime fspeed fstatus fdir _ _ <<< "$line"

    local status_display="[成功]"
    if [[ "$fstatus" == "SUCCESS" ]]; then
      success_count=$((success_count + 1))
    else
      status_display="[失败]"
      fail_count=$((fail_count + 1))
    fi
    total_count=$((total_count + 1))

    printf "%-8s %-30s %-10s %-10s %-14s %-25s\n" \
      "$status_display" "$fname" "$fsize" "${ftime}s" "${fspeed} MB/s" "$fdir"
  done

  echo "------------------------------------------------------------------------------------------------"
  echo "传输统计: 共 ${total_count} 个文件 | 成功: ${success_count} | 失败: ${fail_count}"
  echo "================================================================================================"
  echo ""

  if (( fail_count > 0 )); then
    WEBDAV_FAILED=true
  fi
}

# 检查指定任务（或特定 sha_key）在 WebDAV 传输中是否存在失败记录
has_webdav_failure_for() {
  local check_task="$1"
  local check_key="${2:-}"

  for r in dist/.webdav_reports/*.log; do
    [[ -f "$r" ]] || continue
    local line
    line=$(cat "$r")
    IFS='|' read -r _ _ _ _ fstatus _ ftask fkey <<< "$line"

    if [[ "$fstatus" == "FAILED" ]]; then
      if [[ -n "$check_key" && "$fkey" == "$check_key" ]]; then
        return 0
      elif [[ -z "$check_key" && "$ftask" == "$check_task" ]]; then
        return 0
      fi
    fi
  done
  return 1
}

# 将任务中的文件排队加入 WebDAV 并发上传池（严格按 SHA256 变动推送）
is_nas_pull_task() {
  case "$1" in
    rules|xray|mosdns4|mosdns5|alist|openlist|argo|aria2|agent|dashboard|gost|wireproxy|dpanel|eooce) return 0 ;;
    *) return 1 ;;
  esac
}

queue_task_webdav_uploads() {
  local task="$1"
  if [[ "$WEBDAV_ENABLED" != "true" || ! -f "$LOCAL_CONFIG" ]]; then
    return 0
  fi

  if is_nas_pull_task "$task"; then
    echo "==> [跳过 WebDAV] ${task} 将由 NAS 本地 aria2c 从 GitHub Release 拉取"
    return 0
  fi

  local targets_json
  targets_json=$(jq -c --arg t "$task" '.tasks[$t] // empty' "$LOCAL_CONFIG" 2>/dev/null || echo "")

  if [[ -z "$targets_json" || "$targets_json" == "null" || "$targets_json" == "[]" ]]; then
    return 0
  fi

  local count
  count=$(jq 'length' <<< "$targets_json")
  for (( i=0; i<count; i++ )); do
    local item
    item=$(jq -c ".[$i]" <<< "$targets_json")
    local dir
    dir=$(jq -r '.dir' <<< "$item")
    local file
    file=$(jq -r '.file // .filename' <<< "$item")
    local arch
    arch=$(jq -r '.arch // "linux-arm64"' <<< "$item")

    if [[ "$task" == "rules" ]]; then
      if [[ "$file" == "*_list.txt" ]]; then
        for rf in dist/rules/*_list.txt; do
          [[ -f "$rf" ]] || continue
          local bname
          bname=$(basename "$rf")
          if [[ -f "dist/.rules_changed/${bname}" || "$FORCE_UPDATE" == "true" ]]; then
            upload_to_webdav_async "$rf" "$dir" "$bname" "rules" "$bname"
          fi
        done
      elif [[ "$file" == "*.txt" || "$file" == "*" ]]; then
        for rf in dist/rules/*.txt; do
          [[ -f "$rf" ]] || continue
          local bname
          bname=$(basename "$rf")
          if [[ -f "dist/.rules_changed/${bname}" || "$FORCE_UPDATE" == "true" ]]; then
            upload_to_webdav_async "$rf" "$dir" "$bname" "rules" "$bname"
          fi
        done
      else
        if [[ -f "dist/.rules_changed/${file}" || "$FORCE_UPDATE" == "true" ]]; then
          upload_to_webdav_async "dist/rules/${file}" "$dir" "$file" "rules" "$file"
        fi
      fi
    elif [[ "$task" == "eooce" ]]; then
      local skey="eooce_${arch}_${file}"
      if [[ -f "dist/.sha256_updates/${skey}" || "$FORCE_UPDATE" == "true" ]]; then
        upload_to_webdav_async "dist/${arch}/${file}" "$dir" "$file" "eooce" "$skey"
      fi
    else
      local local_src="dist/${arch}/${file}"
      if [[ ! -f "$local_src" && "$task" == "aria2" && -f "dist/${arch}/aria2c" ]]; then
        local_src="dist/${arch}/aria2c"
      fi
      upload_to_webdav_async "$local_src" "$dir" "$file" "$task" ""
    fi
  done
}

# ==================== 联动 Nginx Lua 接口处理受影响的服务 ====================
trigger_nginx_restarts() {
  if [[ "$WEBDAV_ENABLED" != "true" || ! -f "$LOCAL_CONFIG" ]]; then
    return 0
  fi

  if [[ "$WEBDAV_ONLINE" != "true" ]]; then
    echo "⏭️ [跳过 NAS 通知] WebDAV 不可达（NAS 离线），已跳过触发 /restart，待下次连通时自动补齐"
    return 0
  fi

  local nginx_url nginx_key
  nginx_url=$(jq -r '.nginx.url // empty' "$LOCAL_CONFIG" 2>/dev/null || echo "")
  nginx_key=$(jq -r '.nginx.key // empty' "$LOCAL_CONFIG" 2>/dev/null || echo "")

  if [[ -z "$nginx_url" || -z "$nginx_key" ]]; then
    return 0
  fi

  mapfile -t allowed_svcs < <(jq -r '.nginx.services[]? // empty' "$LOCAL_CONFIG" 2>/dev/null)
  if (( ${#allowed_svcs[@]} == 0 )); then
    return 0
  fi

  # 建立“已成功上传的更新任务 -> 需重启/重载/触发任务”精准映射
  declare -A svcs_to_restart
  svcs_to_restart["__init__"]=1
  unset 'svcs_to_restart["__init__"]'

  for vf in dist/.versions/*; do
    [[ -f "$vf" ]] || continue
    local tname
    tname=$(basename "$vf")

    case "$tname" in
      xray|mosdns5|openlist|argo|aria2)
        # 仅当该任务在 WebDAV 没有失败文件时才触发重启
        if ! has_webdav_failure_for "$tname" ""; then
          svcs_to_restart["$tname"]=1
        fi
        ;;
      arcaea)
        svcs_to_restart["arcaea"]=1
        ;;
      rules)
        svcs_to_restart["rules"]=1
        if compgen -G "dist/.rules_changed/*_list.txt" >/dev/null; then
          svcs_to_restart["mosdns5"]=1
        fi
        if compgen -G "dist/.rules_changed/*.dat" >/dev/null; then
          svcs_to_restart["xray"]=1
        fi
        if [[ -f "dist/.rules_changed/tracker" ]]; then
          svcs_to_restart["aria2"]=1
        fi
        ;;
    esac
  done

  if (( ${#svcs_to_restart[@]} == 0 )); then
    return 0
  fi

  # 过滤出 release.json 白名单中允许的服务，并拼接为逗号分隔列表单次派发
  local target_list=()
  for svc in "${!svcs_to_restart[@]}"; do
    for allowed in "${allowed_svcs[@]}"; do
      if [[ "$allowed" == "$svc" ]]; then
        target_list+=("$svc")
        break
      fi
    done
  done

  if (( ${#target_list[@]} > 0 )); then
    local joined_svcs
    joined_svcs=$(IFS=,; echo "${target_list[*]}")
    echo "=========================================================="
    echo "阶段 4: 远程通知 NAS 执行二进制赋权并依次处理 [${joined_svcs}]..."
    echo "=========================================================="

    local resp
    if resp=$(curl -fsSL --connect-timeout 10 -H "X-Key: ${nginx_key}" "${nginx_url}?service=${joined_svcs}" 2>&1); then
      echo "==> 触发成功: $(jq -r '.message // "OK"' <<< "$resp" 2>/dev/null || echo "$resp")"
    else
      echo "==> 触发失败: ${resp}"
    fi
  fi
}

# ==================== 初始化与版本管理 ====================
init_release_json() {
  local loaded=false

  if [[ "$WEBDAV_ENABLED" == "true" ]]; then
    local webdav_config_url
    webdav_config_url=$(resolve_webdav_url "$WEBDAV_DIR" "$WEBDAV_FILE")
    echo "==> 正在从 WebDAV 获取主配置文件: ${webdav_config_url}"

    if curl -fsSL --http1.1 --connect-timeout 15 -u "${WEBDAV_USER}:${WEBDAV_PASS}" "${webdav_config_url}" -o "$LOCAL_CONFIG" 2>/dev/null; then
      if jq empty "$LOCAL_CONFIG" >/dev/null 2>&1; then
        echo "==> 成功从 NAS 加载 release.json (包含 tasks, version 与 sha256)"
        loaded=true
        WEBDAV_ONLINE=true
      fi
    fi
    if [[ "$WEBDAV_ONLINE" != "true" ]]; then
      echo "⚠️ [NAS 离线] WebDAV 不可达，本次照常构建并更新 GitHub Release，跳过 NAS 回写与 /restart 通知（待下次 WebDAV 连通时自动按 NAS 本地旧状态补齐）"
    fi
  fi

  if [[ "$loaded" != "true" && ! -f "$LOCAL_CONFIG" ]]; then
    echo "==> 尝试从 GitHub Release 下载备用 ${LOCAL_CONFIG}..."
    gh release download "rules" -p "$LOCAL_CONFIG" 2>/dev/null || gh release download "linux-amd64" -p "$LOCAL_CONFIG" 2>/dev/null || true
    if [[ -f "$LOCAL_CONFIG" ]] && jq empty "$LOCAL_CONFIG" >/dev/null 2>&1; then
      loaded=true
    fi
  fi

  if [[ ! -f "$LOCAL_CONFIG" ]] || ! jq empty "$LOCAL_CONFIG" >/dev/null 2>&1; then
    echo '{"tasks":{},"version":{},"sha256":{}}' > "$LOCAL_CONFIG"
  fi

  if [[ $(jq '.version // empty' "$LOCAL_CONFIG") == "" ]]; then
    local tmp
    tmp=$(jq '.version = {}' "$LOCAL_CONFIG") && echo "$tmp" > "$LOCAL_CONFIG"
  fi
  if [[ $(jq '.sha256 // empty' "$LOCAL_CONFIG") == "" ]]; then
    local tmp
    tmp=$(jq '.sha256 = {}' "$LOCAL_CONFIG") && echo "$tmp" > "$LOCAL_CONFIG"
  fi
}

sync_release_json() {
  if [[ ! -f "$LOCAL_CONFIG" ]]; then
    return
  fi

  local committed_items=0

  # 1. 仅提交 WebDAV 上传成功的版本号更新（失败的保留旧版本以便下次补传）
  for vf in dist/.versions/*; do
    [[ -f "$vf" ]] || continue
    local tname
    tname=$(basename "$vf")

    if [[ "$tname" != "rules" && "$tname" != "eooce" ]]; then
      local nver
      nver=$(cat "$vf")
      if is_nas_pull_task "$tname"; then
        local tmp
        tmp=$(jq --arg k "$tname" --arg v "$nver" '.pending[$k] = $v' "$LOCAL_CONFIG")
        echo "$tmp" > "$LOCAL_CONFIG"
        committed_items=$((committed_items + 1))
        continue
      fi

      if has_webdav_failure_for "$tname" ""; then
        echo "⚠️ [部分跳过] ${tname} 因 NAS WebDAV 上传失败，暂不更新其 version 字段（下次自动补传）"
        continue
      fi
      local tmp
      tmp=$(jq --arg k "$tname" --arg v "$nver" '.version[$k] = $v' "$LOCAL_CONFIG")
      echo "$tmp" > "$LOCAL_CONFIG"
      UPDATED_COUNT=$((UPDATED_COUNT + 1))
      committed_items=$((committed_items + 1))
    fi
  done

  # 1.5 记录待 NAS aria2c 拉取的 rules 变更文件列表到 .pending.rules
  if [[ -f "dist/.versions/rules" && -d dist/.rules_changed ]]; then
    local changed_rules=()
    for rf in dist/.rules_changed/*; do
      [[ -f "$rf" ]] || continue
      changed_rules+=("$(basename "$rf")")
    done
    if (( ${#changed_rules[@]} > 0 )); then
      local rules_json
      rules_json=$(printf '%s\n' "${changed_rules[@]}" | jq -R . | jq -s .)
      local tmp_pr
      tmp_pr=$(jq --argjson arr "$rules_json" '.pending.rules = $arr' "$LOCAL_CONFIG")
      echo "$tmp_pr" > "$LOCAL_CONFIG"
      committed_items=$((committed_items + 1))
    fi
  fi

  # 2. 仅提交 WebDAV 上传成功的哈希更新 (.sha256)
  if [[ -d dist/.sha256_updates ]]; then
    for sf in dist/.sha256_updates/*; do
      [[ -f "$sf" ]] || continue
      local key
      key=$(basename "$sf")

      if has_webdav_failure_for "" "$key"; then
        echo "⚠️ [部分跳过] ${key} 因 NAS WebDAV 上传失败，暂不更新其 sha256 字段（下次自动补传）"
        continue
      fi

      local hval
      hval=$(cat "$sf")
      local tmp
      tmp=$(jq --arg k "$key" --arg h "$hval" '.sha256[$k] = $h' "$LOCAL_CONFIG")
      echo "$tmp" > "$LOCAL_CONFIG"
      committed_items=$((committed_items + 1))
    done
  fi

  if [[ -n "${GITHUB_REPOSITORY:-}" ]]; then
    local tmp_repo
    tmp_repo=$(jq --arg r "$GITHUB_REPOSITORY" '.github_repo = $r' "$LOCAL_CONFIG")
    echo "$tmp_repo" > "$LOCAL_CONFIG"
  fi

  local formatted
  formatted=$(jq . "$LOCAL_CONFIG") && echo "$formatted" > "$LOCAL_CONFIG"
  echo "=========================================="
  echo "当前 release.json 最新状态预览:"
  jq '{version: .version, sha256_tracked_files: (.sha256 | length)}' "$LOCAL_CONFIG" || cat "$LOCAL_CONFIG"
  echo "=========================================="

  # 只要有任意一项成功提交，即同步回写 release.json（仅保留成功项，失败项留待下次补传）
  if [[ "$committed_items" -gt 0 || "$FORCE_UPDATE" == "true" ]]; then
    if [[ "$WEBDAV_ENABLED" == "true" && "$WEBDAV_ONLINE" == "true" ]]; then
      echo "==> 正在回写 release.json 到 NAS WebDAV (已提交 ${committed_items} 项成功更新)..."
      upload_to_webdav_async "$LOCAL_CONFIG" "$WEBDAV_DIR" "$WEBDAV_FILE" "system" ""
      wait
    elif [[ "$WEBDAV_ENABLED" == "true" ]]; then
      echo "⏭️ [跳过 WebDAV 回写] NAS 当前离线，已跳过 release.json 回写，仅更新 GitHub Release 备份"
    fi

    echo "==> 正在备份 release.json 到 GitHub Release (rules)..."
    gh_upload_with_retry "rules" "$LOCAL_CONFIG" || true
  else
    echo "==> 本次无新增成功同步项，无需回写 release.json"
  fi
}

# ==================== GitHub Release 限流重试上传器 ====================
gh_upload_with_retry() {
  local tag="$1"
  shift
  local files=("$@")

  if (( ${#files[@]} == 0 )); then
    return 0
  fi

  printf "%s\n" "${files[@]}" | xargs -P 2 -I {} bash -c '
    tag="$1"
    file="$2"
    for ((i=1; i<=5; i++)); do
      if gh release upload "$tag" "$file" --clobber; then
        exit 0
      fi
      echo "⚠️ [第 ${i}/5 次] 上传 $(basename "$file") 至 [${tag}] 遇到服务端异常，4秒后重试..." >&2
      sleep 4
    done
    echo "❌ 上传 $(basename "$file") 至 [${tag}] 彻底失败" >&2
    exit 1
  ' _ "$tag" {}
}

# ==================== 版本比对与并发构建工具 ====================
VERSIONED_TASKS=("agent" "dashboard" "xray" "argo" "mosdns4" "mosdns5" "alist" "openlist" "gost" "wireproxy" "aria2" "dpanel" "arcaea")
UNVERSIONED_TASKS=("eooce" "rules")
ALL_TASKS=("${UNVERSIONED_TASKS[@]}" "${VERSIONED_TASKS[@]}")

gh_curl() {
  local url="$1"
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 15 --max-time 30 -H "Authorization: Bearer ${GITHUB_TOKEN}" "$url"
  else
    curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 15 --max-time 30 "$url"
  fi
}

fetch_latest() {
  local repo="$1"
  gh_curl "https://api.github.com/repos/${repo}/releases/latest" | jq -r '.tag_name // empty'
}

fetch_compare_prerelease() {
  local repo="$1"
  local latest
  latest=$(fetch_latest "$repo")

  local prerelease
  prerelease=$(gh_curl "https://api.github.com/repos/${repo}/releases" | \
    jq -r '[.[] | select(.prerelease == true) | .tag_name | sub("^v";"") | select(test("^[0-9]"))]
           | map(sub("^v";""))
           | sort_by(split(".") | map(tonumber? // 0))
           | reverse | first // empty')

  if [[ -n "$prerelease" ]]; then
    local newer
    newer=$(printf "%s\n%s" "${latest#v}" "${prerelease#v}" | sort -V | tail -n1)
    if [[ "$newer" == "${prerelease#v}" ]]; then
      echo "v${newer}"
      return
    fi
  fi
  echo "$latest"
}

is_up_to_date() {
  local task="$1"
  local new_ver="$2"

  if [[ -z "$new_ver" || "$new_ver" == "null" ]]; then
    echo "==> [警告] 未能获取到 ${task} 的有效版本号，跳过更新" >&2
    return 0
  fi

  if [[ "$FORCE_UPDATE" == "true" ]]; then
    echo "==> [强制更新] ${task} 最新版本为: ${new_ver}"
    return 1
  fi

  local old_ver
  old_ver=$(jq -r --arg k "$task" '.version[$k] // empty' "$LOCAL_CONFIG" 2>/dev/null || echo "")

  if [[ -n "$old_ver" && "$old_ver" == "$new_ver" ]]; then
    echo "==> [已是最新] ${task} (${old_ver}) 无变更，跳过"
    return 0
  fi

  echo "==> [发现更新] ${task}: ${old_ver:-未记录} -> ${new_ver}"
  return 1
}

process_github_release() {
  local task="$1"
  local repo="$2"
  local version="$3"
  local inner_binary="$4"
  local target_name="$5"
  local amd64_file="$6"
  local arm64_file="$7"

  echo "==> [构建开始] ${target_name} (${version})"

  local pids=()
  for plat in "${PLATFORMS[@]}"; do
    (
      local file=""
      [[ "$plat" == "linux-amd64" ]] && file="$amd64_file"
      [[ "$plat" == "linux-arm64" ]] && file="$arm64_file"

      local work_dir="dist/${plat}"
      local url="https://github.com/${repo}/releases/download/${version}/${file}"
      curl -fsSL --retry 3 "$url" -o "${work_dir}/${file}"

      case "$file" in
        *.zip)
          unzip -qo -j "${work_dir}/${file}" "${inner_binary}" -d "${work_dir}"
          if [[ "${inner_binary}" != "${target_name}" ]]; then
            mv -f "${work_dir}/${inner_binary}" "${work_dir}/${target_name}"
          fi
          rm -f "${work_dir}/${file}"
          ;;
        *.tar.gz|*.tgz)
          tar -xzf "${work_dir}/${file}" -C "${work_dir}" "${inner_binary}"
          if [[ "${inner_binary}" != "${target_name}" ]]; then
            mv -f "${work_dir}/${inner_binary}" "${work_dir}/${target_name}"
          fi
          rm -f "${work_dir}/${file}"
          ;;
        *)
          if [[ "${file}" != "${target_name}" ]]; then
            mv -f "${work_dir}/${file}" "${work_dir}/${target_name}"
          fi
          ;;
      esac

      chmod +x "${work_dir}/${target_name}"
      echo "${work_dir}/${target_name}" >> "dist/.upload_${plat#linux-}"
    ) &
    pids+=($!)
  done

  for pid in "${pids[@]}"; do
    wait "$pid"
  done

  echo "$version" > "dist/.versions/${task}"
}

# ==================== 业务任务分支 ====================
run_task() {
  local task="$1"
  case "$task" in
    arcaea)
      local ver
      ver=$(curl -fsSL --retry 3 --connect-timeout 10 "https://arc.listder.xyz/" | jq -r '.value.version // empty' 2>/dev/null || echo "")
      if is_up_to_date "arcaea" "$ver"; then return 0; fi
      echo "$ver" > "dist/.versions/arcaea"
      ;;

    dpanel)
      local ver
      ver=$(fetch_latest "donknap/dpanel")
      if is_up_to_date "dpanel" "$ver"; then return 0; fi
      process_github_release "dpanel" "donknap/dpanel" "$ver" \
        "" "dpanel" \
        "dpanel-ce-musl-amd64" "dpanel-ce-musl-arm64"
      ;;

    eooce)
      echo "==> 执行 eooce (并发下载与 SHA256 检测)"
      local pids=()
      for plat in "${PLATFORMS[@]}"; do
        (
          local subdomain=$([[ "$plat" == "linux-amd64" ]] && echo "amd64" || echo "arm64")
          curl -fsSL --retry 3 "https://${subdomain}.ssss.nyc.mn/agent" -o "dist/${plat}/v0"
          curl -fsSL --retry 3 "https://${subdomain}.ssss.nyc.mn/v1" -o "dist/${plat}/v1"
          chmod +x "dist/${plat}/v0" "dist/${plat}/v1"
        ) &
        pids+=($!)
      done
      for pid in "${pids[@]}"; do
        wait "$pid"
      done

      local eooce_changed=false
      for plat in "${PLATFORMS[@]}"; do
        local arch="${plat#linux-}"
        for bin in "v0" "v1"; do
          local fpath="dist/${plat}/${bin}"
          local key="eooce_${arch}_${bin}"
          local cur_hash
          cur_hash=$(sha256sum "$fpath" | awk '{print $1}')
          local old_hash
          old_hash=$(jq -r --arg k "$key" '.sha256[$k] // empty' "$LOCAL_CONFIG" 2>/dev/null || echo "")

          if [[ "$cur_hash" != "$old_hash" || "$FORCE_UPDATE" == "true" ]]; then
            echo "==> [发现更新] eooce (${arch} ${bin}): ${old_hash:0:10}... -> ${cur_hash:0:10}..."
            eooce_changed=true
            echo "$cur_hash" > "dist/.sha256_updates/${key}"
            echo "$fpath" >> "dist/.upload_${arch}"
          else
            echo "==> [已是最新] eooce (${arch} ${bin}) 哈希未变"
          fi
        done
      done

      if [[ "$eooce_changed" == "true" ]]; then
        touch "dist/.versions/eooce"
      fi
      ;;

    rules)
      echo "==> [rules] 开始受控并发下载规则与数据文件 (并发上限: ${MAX_RULES_JOBS})..."
      declare -A files_to_download=(
        ["ips-v4.txt"]="https://github.com/${GITHUB_REPOSITORY:-$(jq -r '.github_repo // empty' "$LOCAL_CONFIG" 2>/dev/null)}/releases/download/subhub-data/perm4.txt"
        ["ips-v6.txt"]="https://github.com/${GITHUB_REPOSITORY:-$(jq -r '.github_repo // empty' "$LOCAL_CONFIG" 2>/dev/null)}/releases/download/subhub-data/perm64.txt"
        ["adaway_domain_list.txt"]="https://raw.githubusercontent.com/NethServer/dns-community-blacklist/master/adaway.dns"
        ["china_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/release/china-list.txt"
        ["cn_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/domain-list-custom/release/cn.txt"
        ["geocn_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/domain-list-custom/release/geolocation-cn.txt"
        ["direct_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/release/direct-list.txt"
        ["reject_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/release/reject-list.txt"
        ["mobiletrackers_domain_list.txt"]="https://raw.githubusercontent.com/craiu/mobiletrackers/master/list.txt"
        ["adhosts_domain_list.txt"]="https://raw.githubusercontent.com/symbuzzer/Turkish-Ad-Hosts/main/dns"
        ["blocklist_domain_list.txt"]="https://raw.githubusercontent.com/zebpalmer/dns_blocklists/master/blocklist.txt"
        ["iosblock_domain_list.txt"]="https://raw.githubusercontent.com/BlackJack8/iOSAdblockList/master/Regular%20Hosts.txt"
        ["ads_domain_list.txt"]="https://raw.githubusercontent.com/v2fly/domain-list-community/release/category-ads-all.txt"
        ["soteria_ads_domain_list.txt"]="https://raw.githubusercontent.com/soteria-nou/domain-list/master/ads.txt"
        ["pmkol_ads_domain_list.txt"]="https://raw.githubusercontent.com/pmkol/easymosdns/main/rules/ad_domain_list.txt"
        ["proxy_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/release/proxy-list.txt"
        ["gfw_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/v2ray-rules-dat/release/gfw.txt"
        ["not_geocn_domain_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/domain-list-custom/release/geolocation-!cn.txt"
        ["china_ip_list.txt"]="https://raw.githubusercontent.com/Loyalsoldier/geoip/release/text/cn.txt"
        ["gfw_ip_list.txt"]="https://raw.githubusercontent.com/pmkol/easymosdns/main/rules/gfw_ip_list.txt"
        ["cdn_domain_list.txt"]="https://raw.githubusercontent.com/pmkol/easymosdns/main/rules/cdn_domain_list.txt"
        ["geoip-only-cn-private.dat"]="https://github.com/Loyalsoldier/geoip/releases/latest/download/geoip-only-cn-private.dat"
        ["geoip.dat"]="https://raw.githubusercontent.com/Loyalsoldier/geoip/release/geoip.dat"
        ["geosite.dat"]="https://github.com/Loyalsoldier/domain-list-custom/releases/latest/download/geosite.dat"
        ["trackers.txt"]="https://tracker.adysec.com/trackers_best.txt"
      )

      # 优先复用阶段 0 本地刚生成的 SubHub 永续池文件，避免刚上传 Release 又立刻回拉
      declare -A local_subhub_map=(
        ["ips-v4.txt"]="dist/subhub/perm4.txt"
        ["ips-v6.txt"]="dist/subhub/perm64.txt"
      )

      local pids=()
      for fname in "${!files_to_download[@]}"; do
        local local_src="${local_subhub_map[$fname]:-}"
        if [[ -n "$local_src" && -s "$local_src" ]]; then
          cp -f "$local_src" "dist/rules/$fname"
          echo "==> [rules 本地复用] ${fname} <- ${local_src}"
          continue
        fi

        local url="${files_to_download[$fname]}"
        while (( $(jobs -r -p | wc -l) >= MAX_RULES_JOBS )); do
          sleep 0.1
        done

        (
          # 轻微随机错峰（0.0~0.5s），避免同毫秒并发撞击 Fastly/GitHub 限流
          sleep "0.$((RANDOM % 6))"
          local attempt=1
          local max_attempts=3
          local rc=0
          while (( attempt <= max_attempts )); do
            if curl -fsSL --retry 4 --retry-delay 2 --retry-max-time 60 --connect-timeout 15 --max-time 60 "$url" -o "dist/rules/$fname"; then
              exit 0
            else
              rc=$?
            fi
            rm -f "dist/rules/$fname"
            if (( attempt < max_attempts )); then
              local backoff=$(( attempt * 3 + (RANDOM % 4) ))
              echo "⚠️ [rules 重试 ${attempt}/${max_attempts}] ${fname} 下载失败 (exit ${rc})，${backoff}s 后重试..." >&2
              sleep "$backoff"
            fi
            (( attempt++ ))
          done
          echo "❌ [rules 下载失败] ${fname} <- ${url} (curl exit ${rc})" >&2
          exit "$rc"
        ) &
        pids+=($!)
      done

      local rules_dl_failed=0
      for pid in "${pids[@]}"; do
        if ! wait "$pid"; then
          rules_dl_failed=1
        fi
      done
      if (( rules_dl_failed != 0 )); then
        return 1
      fi

      # 清洗 trackers.txt 并生成单行英文逗号分隔的 tracker 文件（供 WebDAV 推送至 aria2）
      if [[ -s "dist/rules/trackers.txt" ]]; then
        tr -d '\r' < "dist/rules/trackers.txt" | grep -E '^(udp|http|https|ws|wss)://' > "dist/rules/trackers.txt.tmp" || true
        if [[ $(wc -l < "dist/rules/trackers.txt.tmp") -ge 5 ]]; then
          mv -f "dist/rules/trackers.txt.tmp" "dist/rules/trackers.txt"
          paste -sd "," "dist/rules/trackers.txt" > "dist/rules/tracker"
        else
          echo "==> [警告] trackers_best.txt 有效行数不足，跳过本次 tracker 更新" >&2
          rm -f "dist/rules/trackers.txt" "dist/rules/trackers.txt.tmp"
        fi
      fi

      # 统一对所有产物（含 trackers.txt 与单行 tracker）做 SHA256 严格比对
      local check_files=("${!files_to_download[@]}")
      [[ -s "dist/rules/tracker" ]] && check_files+=("tracker")

      local rules_changed=false
      for fname in "${check_files[@]}"; do
        local fpath="dist/rules/$fname"
        [[ -s "$fpath" ]] || continue
        local cur_hash
        cur_hash=$(sha256sum "$fpath" | awk '{print $1}')
        local old_hash
        old_hash=$(jq -r --arg k "$fname" '.sha256[$k] // empty' "$LOCAL_CONFIG" 2>/dev/null || echo "")

        if [[ "$cur_hash" != "$old_hash" || "$FORCE_UPDATE" == "true" ]]; then
          echo "==> [发现更新] rules ($fname): ${old_hash:0:10}... -> ${cur_hash:0:10}..."
          rules_changed=true
          echo "$cur_hash" > "dist/.sha256_updates/${fname}"
          touch "dist/.rules_changed/${fname}"
        fi
      done

      if [[ "$rules_changed" == "true" ]]; then
        echo "==> [rules] 规则库有变动，准备按需增量推送单文件"
        touch "dist/.versions/rules"
      else
        echo "==> [已是最新] rules 所有规则与数据文件哈希均未变化，跳过上传"
      fi
      ;;

    agent)
      local ver
      ver=$(fetch_latest "nezhahq/agent")
      if is_up_to_date "agent" "$ver"; then return 0; fi
      process_github_release "agent" "nezhahq/agent" "$ver" \
        "nezha-agent" "nezha-agent-v1" \
        "nezha-agent_linux_amd64.zip" "nezha-agent_linux_arm64.zip"
      ;;

    dashboard)
      local ver
      ver=$(fetch_latest "nezhahq/nezha")
      if is_up_to_date "dashboard" "$ver"; then return 0; fi
      echo "==> [构建开始] dashboard (${ver})"
      local pids=()
      for plat in "${PLATFORMS[@]}"; do
        (
          local file="dashboard-${plat}.zip"
          curl -fsSL --retry 3 "https://github.com/nezhahq/nezha/releases/download/${ver}/${file}" -o "dist/${plat}/${file}"
          unzip -qo -j "dist/${plat}/${file}" "dashboard-${plat}" -d "dist/${plat}"
          mv -f "dist/${plat}/dashboard-${plat}" "dist/${plat}/dashboard"
          chmod +x "dist/${plat}/dashboard"
          rm -f "dist/${plat}/${file}"
          echo "dist/${plat}/dashboard" >> "dist/.upload_${plat#linux-}"
        ) &
        pids+=($!)
      done
      for pid in "${pids[@]}"; do
        wait "$pid"
      done
      echo "$ver" > "dist/.versions/dashboard"
      ;;

    xray)
      local ver
      ver=$(fetch_compare_prerelease "XTLS/Xray-core")
      if is_up_to_date "xray" "$ver"; then return 0; fi
      process_github_release "xray" "XTLS/Xray-core" "$ver" \
        "xray" "xray" \
        "Xray-linux-64.zip" "Xray-linux-arm64-v8a.zip"
      ;;

    argo)
      local ver
      ver=$(fetch_latest "cloudflare/cloudflared")
      if is_up_to_date "argo" "$ver"; then return 0; fi
      process_github_release "argo" "cloudflare/cloudflared" "$ver" \
        "" "argo" \
        "cloudflared-linux-amd64" "cloudflared-linux-arm64"
      ;;

    mosdns4)
      local ver
      ver=$(fetch_latest "pmkol/mosdns-x")
      if is_up_to_date "mosdns4" "$ver"; then return 0; fi
      process_github_release "mosdns4" "pmkol/mosdns-x" "$ver" \
        "mosdns" "mosdns4" \
        "mosdns-linux-amd64.zip" "mosdns-linux-arm64.zip"
      ;;

    mosdns5)
      local ver
      ver=$(fetch_latest "IrineSistiana/mosdns")
      if is_up_to_date "mosdns5" "$ver"; then return 0; fi
      process_github_release "mosdns5" "IrineSistiana/mosdns" "$ver" \
        "mosdns" "mosdns5" \
        "mosdns-linux-amd64.zip" "mosdns-linux-arm64.zip"
      ;;

    alist)
      local ver
      ver=$(fetch_latest "AlistGo/alist")
      if is_up_to_date "alist" "$ver"; then return 0; fi
      process_github_release "alist" "AlistGo/alist" "$ver" \
        "alist" "alist" \
        "alist-linux-amd64.tar.gz" "alist-linux-arm64.tar.gz"
      ;;

    openlist)
      local ver
      ver=$(fetch_latest "OpenListTeam/OpenList")
      if is_up_to_date "openlist" "$ver"; then return 0; fi
      process_github_release "openlist" "OpenListTeam/OpenList" "$ver" \
        "openlist" "openlist" \
        "openlist-linux-amd64.tar.gz" "openlist-linux-arm64.tar.gz"
      ;;

    gost)
      local ver
      ver=$(fetch_latest "go-gost/gost")
      if is_up_to_date "gost" "$ver"; then return 0; fi
      local ver_num="${ver#v}"
      process_github_release "gost" "go-gost/gost" "$ver" \
        "gost" "gost" \
        "gost_${ver_num}_linux_amd64v3.tar.gz" "gost_${ver_num}_linux_arm64.tar.gz"
      ;;

    wireproxy)
      local ver
      ver=$(fetch_latest "windtf/wireproxy")
      if is_up_to_date "wireproxy" "$ver"; then return 0; fi
      process_github_release "wireproxy" "windtf/wireproxy" "$ver" \
        "wireproxy" "wireproxy" \
        "wireproxy_linux_amd64.tar.gz" "wireproxy_linux_arm64.tar.gz"
      ;;

    aria2)
      local ver
      ver=$(fetch_latest "AnInsomniacy/aria2-next")
      if is_up_to_date "aria2" "$ver"; then return 0; fi
      local ver_clean="${ver#v}"
      process_github_release "aria2" "AnInsomniacy/aria2-next" "$ver" \
        "" "aria2c" \
        "aria2-next-${ver_clean}-linux-x86_64" "aria2-next-${ver_clean}-linux-aarch64"
      ;;

    *)
      echo "错误: 未识别的任务: $task" >&2
      exit 1
      ;;
  esac
}

# ==================== SubHub 同步与环境准备 ====================
run_subhub_sync() {
  echo "=========================================================="
  echo "阶段 0: SubHub KV 与 SSTP 探测同步..."
  echo "=========================================================="

  local repo="${GH_REPO:-${GITHUB_REPOSITORY:-}}"
  local ref="${GH_REF:-${GITHUB_REF_NAME:-main}}"

  if [[ ! -f "subhub_sync.mjs" ]]; then
    if [[ -z "$repo" ]]; then
      echo "❌ 缺少 subhub_sync.mjs 且未设置 GH_REPO" >&2
      exit 1
    fi
    echo "==> 按需拉取 subhub_sync.mjs (ref: ${ref})..."
    curl -fsSL -H "Authorization: Bearer ${GH_TOKEN:-${GITHUB_TOKEN:-}}"       -H "Accept: application/vnd.github.raw"       "https://api.github.com/repos/${repo}/contents/subhub_sync.mjs?ref=${ref}"       -o "subhub_sync.mjs"
    echo "✅ 已拉取 subhub_sync.mjs"
  fi

  echo "==> 下载上次 SubHub Release 哈希记录 (subhub_hashes.json)..."
  if gh release download subhub-data -R "$repo" -p "subhub_hashes.json" --clobber 2>/dev/null; then
    echo "✅ 已加载上次的 subhub_hashes.json"
  else
    echo "ℹ️ 未找到历史哈希记录，初始化为空"
    echo "{}" > subhub_hashes.json
  fi

  echo "==> 执行 node subhub_sync.mjs..."
  node subhub_sync.mjs

  if [[ -f "dist/subhub/subhub_hashes.json" ]]; then
    echo "==> 上传 SubHub 变动资产到 Release (subhub-data)..."
    if ! gh release view subhub-data -R "$repo" >/dev/null 2>&1; then
      echo "📦 首次创建 Release: subhub-data"
      gh release create subhub-data -R "$repo" --target "$ref"         --title "SubHub 数据池"         --notes "自动同步的 SSTP 节点池、优选 IP 与 CIDR 热库/永续池"
    fi
    mapfile -t subhub_assets < <(find dist/subhub -maxdepth 1 -type f -size +0c | sort)
    if (( ${#subhub_assets[@]} > 0 )); then
      echo "==> 批量上传 ${#subhub_assets[@]} 个非空资产至 [subhub-data]..."
      gh_upload_with_retry "subhub-data" "${subhub_assets[@]}"
    fi
    echo "✅ SubHub Release 资产上传完成"
  fi
}

ensure_release_tools() {
  if ! command -v unzip >/dev/null 2>&1; then
    echo "📦 检测到缺少 unzip，正在安装..."
    sudo apt-get update -qq && sudo apt-get install -y -qq unzip
    echo "✅ unzip 安装完成"
  fi
}

# ==================== 主流程控制 ====================
main() {
  local raw_target="${TARGET:-all}"
  local run_subhub="false"
  local run_release="false"
  local release_target="all"

  if [[ "$raw_target" == "all" ]]; then
    run_subhub="true"
    run_release="true"
    release_target="all"
  elif [[ "$raw_target" == "subhub" ]]; then
    run_subhub="true"
  elif [[ "$raw_target" == "release" ]]; then
    run_release="true"
    release_target="all"
  else
    run_release="true"
    release_target="$raw_target"
  fi

  echo "📋 执行计划: target=${raw_target} | SubHub=${run_subhub} | Release=${run_release} (${release_target})"

  if [[ "$run_subhub" == "true" ]]; then
    run_subhub_sync
  fi

  if [[ "$run_release" != "true" ]]; then
    echo "✅ 仅执行 SubHub 同步完成，跳过软件与规则构建。"
    return 0
  fi

  ensure_release_tools
  init_release_json

  echo "=========================================================="
  echo "阶段 1: 并发检测版本/哈希并构建目标资产..."
  echo "=========================================================="

  local clean_target
  clean_target=$(echo "$release_target" | tr ',' ' ' | xargs)

  local tasks_to_run=()
  if [[ -z "$clean_target" || "$clean_target" == "all" ]]; then
    tasks_to_run=("${ALL_TASKS[@]}")
  else
    read -ra tasks_to_run <<< "$clean_target"
  fi

  local main_pids=()
  for t in "${tasks_to_run[@]}"; do
    run_task "$t" &
    main_pids+=($!)
  done
  local task_failed=false
  for i in "${!main_pids[@]}"; do
    if ! wait "${main_pids[$i]}"; then
      echo "❌ [任务失败] ${tasks_to_run[$i]} 执行异常退出" >&2
      task_failed=true
    fi
  done
  if [[ "$task_failed" == "true" ]]; then
    echo "❌ 阶段 1 有并发任务失败，中止后续上传" >&2
    exit 1
  fi

  echo "=========================================================="
  echo "阶段 2: 批量推送构建产物到 GitHub Release..."
  echo "=========================================================="

  if [[ -f dist/.upload_amd64 ]]; then
    mapfile -t amd64_list < <(sort -u dist/.upload_amd64)
    if (( ${#amd64_list[@]} > 0 )); then
      echo "==> 批量上传 [linux-amd64] 变动资产: ${amd64_list[*]}"
      gh_upload_with_retry "linux-amd64" "${amd64_list[@]}"
    fi
  fi

  if [[ -f dist/.upload_arm64 ]]; then
    mapfile -t arm64_list < <(sort -u dist/.upload_arm64)
    if (( ${#arm64_list[@]} > 0 )); then
      echo "==> 批量上传 [linux-arm64] 变动资产: ${arm64_list[*]}"
      gh_upload_with_retry "linux-arm64" "${arm64_list[@]}"
    fi
  fi

  if [[ -f dist/.versions/rules ]]; then
    local rules_files=()
    for flag in dist/.rules_changed/*; do
      [[ -f "$flag" ]] || continue
      local fname
      fname=$(basename "$flag")
      if [[ -f "dist/rules/${fname}" ]]; then
        rules_files+=("dist/rules/${fname}")
      fi
    done

    if (( ${#rules_files[@]} > 0 )); then
      echo "==> 批量上传 [rules] 变更资产 (${#rules_files[@]} 个): ${rules_files[*]}"
      gh_upload_with_retry "rules" "${rules_files[@]}"
    fi
  fi

  echo "=========================================================="
  echo "阶段 3: 并发推送更新文件至 NAS WebDAV (仅推变动文件)..."
  echo "=========================================================="

  for vf in dist/.versions/*; do
    [[ -f "$vf" ]] || continue
    local updated_task
    updated_task=$(basename "$vf")
    queue_task_webdav_uploads "$updated_task"
  done
  wait

  print_webdav_summary
  sync_release_json
  trigger_nginx_restarts

  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "updated_count=${UPDATED_COUNT}" >> "$GITHUB_OUTPUT"
    echo "release_json=$(jq -c .version "$LOCAL_CONFIG" 2>/dev/null || echo '{}')" >> "$GITHUB_OUTPUT"
  fi
}

main
