#!/usr/bin/env bash
# Run from the repository root. Reuse the same Debian build across runtime images.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  set -- debian:bookworm-slim ubuntu:22.04 ubuntu:24.04
fi
run=(docker run --rm --init --network none --cap-drop ALL --read-only --tmpfs /tmp)
expected=''
for distro in "$@"; do
  echo "Testing OpenDeck on $distro"
  for stage in runtime verify; do
    image="opendeck-$stage"
    docker build --build-arg "RUNTIME_BASE=$distro" --target "$stage" --tag "$image" .
    checksum=$("${run[@]}" --entrypoint sha256sum "$image" /usr/local/bin/opendeck)
    echo "$distro $stage $checksum"
    if [ -z "$expected" ]; then expected=$checksum; fi
    if [ "$checksum" != "$expected" ]; then
      echo "Expected identical OpenDeck binaries for every image" >&2
      exit 1
    fi
    if [ "$stage" = verify ]; then
      "${run[@]}" "$image"
      continue
    fi
    "${run[@]}" --entrypoint /bin/sh "$image" -eu -c '
      . /etc/os-release
      echo "$PRETTY_NAME / $(uname -m) / $(getconf GNU_LIBC_VERSION)"
      ldd /usr/local/bin/opendeck
      test "$(id -u)" != 0
      for exe in node bun herdr cargo; do
        if command -v "$exe"; then exit 1; fi
      done
      export OPENDECK_STATE=/tmp/state
      mkdir /tmp/project
      opendeck serve /tmp/project > /tmp/startup &
      web=$!
      for i in $(seq 1 60); do
        if grep -q 127.0.0.1 /tmp/startup; then break; fi
        sleep 0.1
      done
      grep -q 127.0.0.1 /tmp/startup
      opendeck status
      kill "$web"
      wait "$web" || test "$?" = 143
      opendeck retire
      echo "PASS standalone Linux runtime and independent daemon"
    '
  done
done
echo "PASS matching Linux binary across all requested images"
