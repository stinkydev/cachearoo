#!/bin/bash

# Build script for creating Debian package
set -e

VERSION=$(node version.js)
PACKAGE_DIR="setup/deb"
NODE_VERSION="24.24.0"  # keep in step with setup/win/make-installer.bat

echo "Building Cachearoo Debian package version $VERSION"

# Clean previous builds (the files of an earlier build, not .gitkeep)
find "$PACKAGE_DIR/opt/cachearoo" -mindepth 1 -maxdepth 1 ! -name .gitkeep -exec rm -rf {} +

# Create the application structure
mkdir -p "$PACKAGE_DIR/opt/cachearoo/app"
mkdir -p "$PACKAGE_DIR/var/lib/cachearoo/buckets"
mkdir -p "$PACKAGE_DIR/opt/cachearoo/logs"

# Copy built application
cp -r build/* "$PACKAGE_DIR/opt/cachearoo/"

# Move the app files to the app subdirectory
mv "$PACKAGE_DIR/opt/cachearoo/app" "$PACKAGE_DIR/opt/cachearoo/app_temp"
mkdir -p "$PACKAGE_DIR/opt/cachearoo/app"
mv "$PACKAGE_DIR/opt/cachearoo/app_temp"/* "$PACKAGE_DIR/opt/cachearoo/app/"
rmdir "$PACKAGE_DIR/opt/cachearoo/app_temp"

# No node_modules: build/app/app.js is the bundled server (see bundle.js)

# Copy config file
cp config-linux.json "$PACKAGE_DIR/opt/cachearoo/config.json"

# Copy licensing / third-party notices for compliance
cp LICENSE "$PACKAGE_DIR/opt/cachearoo/LICENSE"
cp THIRD-PARTY-NOTICES.md "$PACKAGE_DIR/opt/cachearoo/THIRD-PARTY-NOTICES.md"

# Download Node.js binary for Linux
NODE_URL="https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz"
echo "Downloading Node.js $NODE_VERSION..."

# Download and extract Node.js
curl -fL "$NODE_URL" -o /tmp/node.tar.xz
# Check it against the SHA-256 list nodejs.org publishes for the release
EXPECTED_SHA=$(curl -fsL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | awk -v f="node-v$NODE_VERSION-linux-x64.tar.xz" '$2 == f { print $1 }')
ACTUAL_SHA=$(sha256sum /tmp/node.tar.xz | awk '{ print $1 }')
if [ -z "$EXPECTED_SHA" ] || [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
  echo "Checksum mismatch for Node.js $NODE_VERSION: expected '$EXPECTED_SHA', got '$ACTUAL_SHA'" >&2
  exit 1
fi
tar -xf /tmp/node.tar.xz -C /tmp/
cp "/tmp/node-v$NODE_VERSION-linux-x64/bin/node" "$PACKAGE_DIR/opt/cachearoo/node"
rm -rf /tmp/node-v$NODE_VERSION-linux-x64 /tmp/node.tar.xz

# Make node executable
chmod +x "$PACKAGE_DIR/opt/cachearoo/node"

# Update control file with current version
sed -i "s/Version: .*/Version: $VERSION/" "$PACKAGE_DIR/DEBIAN/control"

# Build the package
mkdir -p "setup/deb/output"
PACKAGE_NAME="cachearoo_${VERSION}_amd64.deb"
dpkg-deb --build "$PACKAGE_DIR" "setup/deb/output/$PACKAGE_NAME"

echo "Debian package created: setup/deb/output/$PACKAGE_NAME"