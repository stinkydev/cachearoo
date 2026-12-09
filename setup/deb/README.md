# Cachearoo Ubuntu Installation

This directory contains the setup files for creating a Debian package (.deb) for Ubuntu systems.

## Installation

### From GitHub Releases

1. Download the latest `.deb` package from the [releases page](https://github.com/stinkydev/cachearoo/releases)
2. Install the package:
   ```bash
   sudo dpkg -i cachearoo_*.deb
   ```

### Manual Build

If you want to build the package yourself:

1. Build the application:
   ```bash
   npm install
   npm run build
   ```

2. Create the Debian package:
   ```bash
   npm run package-deb
   ```

3. The package will be created in `setup/deb/output/`

## Service Management

After installation, Cachearoo will be installed as a systemd service:

```bash
# Start the service
sudo systemctl start cachearoo

# Enable auto-start on boot
sudo systemctl enable cachearoo

# Check service status
sudo systemctl status cachearoo

# View logs
sudo journalctl -u cachearoo -f

# Stop the service
sudo systemctl stop cachearoo

# Restart the service
sudo systemctl restart cachearoo
```

## Configuration

- **Service runs as**: `cachearoo` user (created automatically)
- **Installation directory**: `/opt/cachearoo/`
- **Log directory**: `/var/log/cachearoo/`
- **Port**: 4300 (HTTP)
- **Admin interface**: http://localhost:4300

## Package Contents

- Embedded Node.js runtime (no external Node.js installation required)
- Complete application with all dependencies
- Systemd service configuration
- Automatic user creation and permissions setup
- Log rotation and management

## Upgrading

Install the newer package over the installed one:

```bash
sudo apt install ./cachearoo_<version>_amd64.deb
```

An upgrade keeps the data in `/var/lib/cachearoo` and the logs, and starts the service again
if it was running.

Packages up to 1.0.15 deleted `/opt/cachearoo`, `/var/lib/cachearoo` and `/var/log/cachearoo`
whenever their removal script ran, an upgrade included. A newer package disarms that script
before it runs and keeps hard links to the data, so upgrading from 1.0.15 or older keeps the data
too. Should the old script run anyway, the data is put back and the upgrade stops with a message
to install the package again, which then completes it.

## Uninstallation

```bash
sudo dpkg -r cachearoo       # removes the program; keeps the data and the cachearoo user
sudo dpkg --purge cachearoo  # also deletes /var/lib/cachearoo, /var/log/cachearoo and the user
```

## Security Features

The systemd service runs with enhanced security:
- Dedicated non-privileged user account
- Restricted filesystem access
- Private temporary directories
- System call filtering
- No new privileges escalation

## Troubleshooting

### Check if the service is running
```bash
sudo systemctl status cachearoo
```

### View recent logs
```bash
sudo journalctl -u cachearoo -n 50
```

### Test connectivity
```bash
curl http://localhost:4300
```

### Verify installation
```bash
dpkg -l | grep cachearoo
```