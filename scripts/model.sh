#!/bin/bash
set -euo pipefail
file=resources/models/transnetv2.onnx
mkdir -p resources/models
if [[ ! -f "$file" ]]; then
  curl -fL --retry 3 https://huggingface.co/elya5/transnetv2/resolve/e1cfcb717af91e41ffb84b5fd851505682c576ee/transnetv2.onnx -o "$file.tmp"
  mv "$file.tmp" "$file"
fi
echo "c4d54a682bace32f25136ef83ca2c9d403e8f8193775efeb995172a0d95a8e0c  $file" | shasum -a 256 -c -
