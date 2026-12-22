FROM ubuntu:24.04 AS nsjail-builder

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    autoconf \
    bison \
    ca-certificates \
    flex \
    g++ \
    gcc \
    git \
    libnl-route-3-dev \
    libprotobuf-dev \
    libtool \
    make \
    pkg-config \
    protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

COPY broker/patches/nsjail-3.4-broker-sync.patch /tmp/nsjail-3.4-broker-sync.patch

RUN git clone --depth 1 --branch 3.4 --recurse-submodules https://github.com/google/nsjail.git /nsjail \
    && test "$(git -C /nsjail rev-parse HEAD)" = "079d70dda4aa1edd9512cfd25ff1e47e316dc355" \
    && git -C /nsjail apply --check /tmp/nsjail-3.4-broker-sync.patch \
    && git -C /nsjail apply /tmp/nsjail-3.4-broker-sync.patch \
    && make -C /nsjail -j"$(nproc)" \
    && /nsjail/nsjail --help 2>&1 | grep -q -- '--broker_sync_fds'

FROM ubuntu:24.04 AS broker-builder

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    coreutils \
    g++ \
    make \
    && rm -rf /var/lib/apt/lists/*

COPY broker /broker-src

RUN make -C /broker-src verify-deps \
    && make -C /broker-src release \
    && test -x /broker-src/build/release/oj-broker

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    g++ \
    gcc \
    gnupg \
    libc6 \
    libnl-route-3-200 \
    libprotobuf32t64 \
    libstdc++6 \
    openjdk-17-jdk \
    python3 \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y --no-install-recommends nodejs \
    && apt-get purge -y --auto-remove curl gnupg \
    && rm -rf /var/lib/apt/lists/*

COPY --from=nsjail-builder /nsjail/nsjail /usr/local/bin/nsjail
COPY --from=broker-builder /broker-src/build/release/oj-broker /usr/local/bin/oj-broker
RUN chmod 0755 /usr/local/bin/nsjail /usr/local/bin/oj-broker

WORKDIR /opt/onlinejudge/runner

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

RUN rm -rf /opt/onlinejudge/runner/broker \
    && chmod +x /opt/onlinejudge/runner/scripts/build-rootfs.sh \
       /opt/onlinejudge/runner/tests/*.sh \
    && /opt/onlinejudge/runner/scripts/build-rootfs.sh \
    && chmod 0700 /opt/onlinejudge/runner

ENV PORT=8080
EXPOSE 8080

CMD ["npm", "start"]
