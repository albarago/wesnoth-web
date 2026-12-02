FROM emscripten/emsdk:5.0.7@sha256:4e332f7343b6f66320bf72f7ecc01a3d9f3866721a13b0e5c7b96505d6ab148a

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    autoconf \
    autoconf-archive \
    automake \
    bash \
    bison \
    ca-certificates \
    ccache \
    cmake \
    file \
    flex \
    ffmpeg \
    gettext \
    g++ \
    curl \
    make \
    patch \
    xz-utils \
    git \
    libtool \
    ninja-build \
    pkg-config \
    python3 \
    rsync \
    unzip \
    zip \
    && rm -rf /var/lib/apt/lists/*

COPY wasm-pkg-config ninja-two-jobs /tmp/wesnoth-tools/
RUN mv /usr/bin/pkg-config /usr/bin/pkg-config.real \
    && install -m 755 /tmp/wesnoth-tools/wasm-pkg-config /usr/bin/pkg-config \
    && mv /usr/bin/ninja /usr/bin/ninja.real \
    && install -m 755 /tmp/wesnoth-tools/ninja-two-jobs /usr/bin/ninja

WORKDIR /wesnoth

COPY build-web.sh /usr/local/bin/wesnoth-web-build
RUN chmod +x /usr/local/bin/wesnoth-web-build

ENTRYPOINT ["/usr/local/bin/wesnoth-web-build"]
