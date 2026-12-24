#!/bin/bash
set -euo pipefail
file=resources/models/transnetv2.onnx
hash=c4d54a682bace32f25136ef83ca2c9d403e8f8193775efeb995172a0d95a8e0c
check=(shasum -a 256 -c -)
if command -v sha256sum >/dev/null; then check=(sha256sum -c -); fi
mkdir -p resources/models
if [[ -f "$file" ]] && echo "$hash  $file" | "${check[@]}"; then
  exit 0
fi
temp=$(mktemp "${TMPDIR:-/tmp}/transnetv2.XXXXXX")
trap 'rm -f "$temp"' EXIT
curl -fsSL --retry 3 --retry-all-errors https://huggingface.co/elya5/transnetv2/resolve/e1cfcb717af91e41ffb84b5fd851505682c576ee/transnetv2.onnx -o "$temp"
echo "$hash  $temp" | "${check[@]}"
mv "$temp" "$file"
