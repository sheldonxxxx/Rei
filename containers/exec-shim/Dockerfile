# The exec shim (ADR 0025): lets sandbox programs that ignore the proxy variables reach the egress proxy. It answers the
# sandbox's DNS with fake addresses, and turns a connection to one (or to a literal outside IPv4 address) into an
# authenticated CONNECT to egress:3128 with the connecting process's run token. Its only dependency is the workspace's own @rei/logging (plain TypeScript), copied in
# and linked by hand, so there is nothing to install.
# Build from the repository root:  docker build -f containers/exec-shim/Dockerfile -t rei/exec-shim:dev .
# compose runs it in the sandbox's network and process namespaces (network_mode and pid: service:exec-pod); start.sh sets up its
# routes and DNS rule as root at every start, then drops for good to its own uid with three capabilities.

FROM node:26.13.1-alpine3.24
RUN apk add --no-cache iptables iproute2 setpriv
WORKDIR /app
COPY packages/logging/package.json ./packages/logging/package.json
COPY packages/logging/src ./packages/logging/src
# A symlink, as npm makes for a workspace: Node will not strip types from a file whose real path is under node_modules.
RUN mkdir -p node_modules/@rei && ln -s ../../packages/logging node_modules/@rei/logging
WORKDIR /app/apps/exec-shim
COPY apps/exec-shim/package.json ./package.json
COPY apps/exec-shim/src ./src
COPY containers/exec-shim/start.sh /usr/local/bin/exec-shim-start
# exec-pod runs the same image with this command instead (ADR 0040).
COPY containers/exec-shim/pod.sh /usr/local/bin/exec-pod-start
# The shim's own uid: not the agent's 1000, so the agent's commands cannot signal or trace it.
ENV NODE_ENV=production \
    SHIM_UID=10053 \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
USER 0:0
CMD ["/usr/local/bin/exec-shim-start"]
