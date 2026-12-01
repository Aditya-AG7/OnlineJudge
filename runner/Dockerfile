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

RUN git clone --depth 1 --branch 3.4 --recurse-submodules https://github.com/google/nsjail.git /nsjail \
    && make -C /nsjail -j"$(nproc)"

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

WORKDIR /opt/onlinejudge/runner

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

RUN chmod +x /opt/onlinejudge/runner/scripts/build-rootfs.sh \
    /opt/onlinejudge/runner/tests/*.sh \
    && /opt/onlinejudge/runner/scripts/build-rootfs.sh \
    && chmod 0700 /opt/onlinejudge/runner

ENV PORT=8080
EXPOSE 8080

CMD ["npm", "start"]
