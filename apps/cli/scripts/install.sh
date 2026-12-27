#!/bin/sh
# macOS / Linux 独立包入口：在解压目录执行 sh install.sh，无需安装 Bun。
set -eu
src=$(CDPATH='' cd "$(dirname "$0")" && pwd)
bin=${HOME:?}/.local/bin
root=$HOME/.local/share/profer-cli
cmd=$bin/profer
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ -x "$src/profer" ] && [ -f "$src/programmatic-runtime.json" ] || fail '请在完整的 Profer CLI 发行包中运行安装脚本。'
mkdir -p "$bin" "$root"
old=''
if [ -L "$cmd" ]; then
  old=$(readlink "$cmd")
  dir=$(dirname "$old")
  [ "$(dirname "$dir")" = "$root" ] && [ "$old" = "$dir/profer" ] && [ -f "$dir/.profer-install" ] || fail "已有其他链接，未覆盖：$cmd"
elif [ -e "$cmd" ]; then
  fail "已有其他文件，未覆盖：$cmd"
fi
# 先在独立目录验证，再切换链接；已运行的旧进程可继续加载自己的依赖。
next=$(mktemp -d "$root/runtime.XXXXXXXX")
tmp=''
trap 'if [ -n "$tmp" ]; then rm -rf "$tmp"; fi; if [ -n "$next" ]; then rm -rf "$next"; fi' EXIT
cp -R "$src/profer" "$src/programmatic.js" "$src/programmatic-runtime.json" "$src/node_modules" "$next/"
version=$("$next/profer" --version) || fail '新版本启动失败，未切换命令。'
: > "$next/.profer-install"
if [ -n "$old" ]; then
  tmp=$(mktemp -d "$bin/.profer.XXXXXXXX")
  ln -s "$next/profer" "$tmp/profer"
  mv -f "$tmp/profer" "$cmd"
else
  ln -s "$next/profer" "$cmd"
fi
next=''
printf 'Profer CLI %s 已安装：%s\n' "$version" "$cmd"
case ":$PATH:" in
  *":$bin:"*) ;;
  *) printf '%s\n' '请在 shell 启动文件中加入以下一行，并重新打开终端：' 'export PATH="$HOME/.local/bin:$PATH"' ;;
esac
