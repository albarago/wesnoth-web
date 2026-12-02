FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git cmake ninja-build g++ libboost-all-dev libicu-dev \
    libssl-dev zlib1g-dev libbz2-dev liblzma-dev libzstd-dev gettext
WORKDIR /src
RUN git init -q && git remote add origin https://github.com/wesnoth/wesnoth.git \
    && git fetch --quiet --depth 1 origin 9f54f6a4f65b0d942a70436372e7cf28c4ba14d0 \
    && git checkout --quiet --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = '9f54f6a4f65b0d942a70436372e7cf28c4ba14d0' \
    && git submodule update --init --recursive --depth 1
RUN cmake -G Ninja -S . -B /build -DCMAKE_BUILD_TYPE=Release -DENABLE_GAME=OFF \
    -DENABLE_SERVER=ON -DENABLE_CAMPAIGN_SERVER=OFF -DENABLE_NLS=OFF -DENABLE_TESTS=OFF \
    && cmake --build /build --target wesnothd --parallel 1 \
    && /build/wesnothd --version | grep -Fx 'Battle for Wesnoth server 1.18.8' \
    && mkdir -p /runtime/usr/local/bin \
    && install -s /build/wesnothd /runtime/usr/local/bin/wesnothd \
    && ldd /build/wesnothd > /tmp/linked-libraries \
    && ! grep -q 'not found' /tmp/linked-libraries \
    && awk '/=> \// {print $3}' /tmp/linked-libraries | xargs -r cp -L --parents -t /runtime

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
COPY --from=build /runtime/ /
USER nobody
RUN /usr/local/bin/wesnothd --version | grep -Fx 'Battle for Wesnoth server 1.18.8'
ENTRYPOINT ["/usr/local/bin/wesnothd"]
