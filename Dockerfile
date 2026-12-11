# Build stage: compiles the server and the admin page.
FROM node:24 AS build

WORKDIR /usr/opt/cachearoo
COPY package.json package-lock.json ./
RUN npm ci
COPY _admin/package.json _admin/package-lock.json ./_admin/
RUN cd _admin && npm ci
COPY . .
RUN npm run build

# Runtime stage: the built server and its production dependencies only.
FROM node:24-slim

WORKDIR /opt/cachearoo
COPY --from=build /usr/opt/cachearoo/build/ ./
# build/ has the lockfile (copy-assets.js), so this installs the tested versions
RUN npm ci --omit=dev --no-audit --no-fund
COPY config-linux.json ./config.json
RUN mkdir -p /var/lib/cachearoo/buckets /var/log/cachearoo

VOLUME /var/lib/cachearoo
EXPOSE 4300
CMD ["node", "app/app.js"]
