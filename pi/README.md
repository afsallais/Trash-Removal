# Instant trash alerts from a Raspberry Pi

GitHub's scheduled sender often runs only a few times a day. This small service stays connected to Firebase and sends each "trash is full" alert within seconds. Any always-on Linux computer with systemd works.

The GitHub sender can stay on as a backup. Both record what they sent, so nobody gets an alert twice.

## Install

1. Get the key. In the [Firebase console](https://console.firebase.google.com/project/trash-removal-27506/settings/serviceaccounts/adminsdk), open **Project settings → Service accounts** and press **Generate new private key**. If you still have the file you used for `FIREBASE_SERVICE_ACCOUNT_JSON`, use that instead.
2. Copy it to the Pi. From PowerShell in your Downloads folder, with your own file name, user and Pi name:

   ```
   scp .\your-key-file.json pi@raspberrypi:firebase-key.json
   ```
3. On the Pi:

   ```
   sudo apt install -y git
   git clone https://github.com/afsallais/Trash-Removal.git
   cd Trash-Removal
   sudo bash pi/install.sh ~/firebase-key.json
   ```
4. When it says "Done", delete the copies you no longer need, on the Pi and the PC:

   ```
   rm ~/firebase-key.json
   ```

The key gives full access to the Firebase project. Never put it in a repository or a chat.

## Look after it

| | |
|---|---|
| See what it's doing | `journalctl -u chore-alerts -n 20` |
| Update | `git pull && sudo bash pi/install.sh` |
| Remove | `sudo bash pi/install.sh --remove` |
