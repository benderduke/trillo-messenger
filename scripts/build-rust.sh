#!/usr/bin/env bash
# Compila il server Rust per il Raspberry (e per questo PC) in dist/.
# Eseguibili statici: sul Raspberry non serve installare nulla.
#   pip install ziglang cargo-zigbuild   (una volta sola)
#   scripts/build-rust.sh
set -euo pipefail
cd "$(dirname "$0")/.."
targets=(aarch64-unknown-linux-musl armv7-unknown-linux-musleabihf x86_64-unknown-linux-musl)
rustup target add "${targets[@]}"
mkdir -p dist
for t in "${targets[@]}"; do
  cargo zigbuild --release --locked --manifest-path server-rs/Cargo.toml --target "$t"
  cp "server-rs/target/$t/release/trillo-server" "dist/trillo-server-${t%%-*}"
done
cp scripts/installa-rust.sh dist/
ls -lh dist
