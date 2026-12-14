---
sidebar_position: 100
---

# Config File

A config file can be provided as an alternative to the UI configuration.

:::note Interaction with the web UI
While the config file does not need to include all keys from the below example, specifying `FRAMELEAF_CONFIG_FILE` will disable the ability to edit other properties from the Frameleaf web UI.
:::

### Activating file changes

To change a setting, edit the mounted file and restart the server:

- **If the edited file is valid:** the server starts with the new settings and logs `The config file changed since it was last used`.
- **If the edited file is missing, unreadable or invalid:** the server still starts, on the settings from the last time the file was used, and logs an error that begins `The config file in FRAMELEAF_CONFIG_FILE cannot be used`. The settings stay read-only. Fix the file and restart the server to use it.

A restart checks the file's format and values, but not whether services named in it respond. The reload below also runs the checks the web app runs when it saves settings, such as signing in to the mail server.

The server records the file configuration it uses as an activated epoch. Editing the mounted file does not activate new settings in an already running process. Each worker must have the same configuration file and environment overlay as the server; a running worker that cannot reproduce the activated configuration refuses to use different file contents.

To apply an edit without a restart, an administrator session can read `GET /api/system-config/config-file/activation`, then request `POST /api/system-config/config-file/reload` with only `{ "expectedEpoch": <the returned epoch> }`. The server reads its existing configured path, validates the complete candidate, and commits a new epoch only if the expected epoch still matches. Neither endpoint accepts a filename, configuration contents, credentials, or an environment override. API keys and shared links cannot activate configuration files.

A stale epoch returns `409`; read the current epoch before deciding whether to submit another activation. Invalid or unavailable files leave the activated epoch unchanged. If activation commits but its notification fails, the response is `503` with `effective_config_activated_notification_pending`: the committed epoch remains authoritative. Read the activation endpoint to reconcile before retrying. Responses are private and must not be cached.

Keep the activated file contents available to every worker. A process that has already captured that epoch continues using its immutable validated snapshot; a process that has not captured it, such as a command-line tool, refuses different or missing contents until the server is restarted or the file is reloaded. Every server and worker container must use the same `FRAMELEAF_CONFIG_FILE` setting.

### Switching between web settings and a config file

The source of the settings changes only when the server starts.

- **Adding `FRAMELEAF_CONFIG_FILE` to a server that has settings saved from the web app:** at startup the server validates the file and, if it is valid, records a new file epoch and logs `Settings now come from the config file`. The settings pages then show that the configuration is set by a config file and cannot be edited.
- **If the file is missing, unreadable or invalid at that startup:** the server still starts, on the settings saved in the database, and logs an error that begins `FRAMELEAF_CONFIG_FILE is set, but the server cannot switch to the config file`. The settings stay read-only while the variable is set. Fix the file and restart the server to switch, or remove the variable.
- **Removing `FRAMELEAF_CONFIG_FILE`:** at startup the server records a new database epoch, logs `FRAMELEAF_CONFIG_FILE is no longer set`, and the settings can be edited in the web app again. They keep the values the config file had when it was last activated: every time a file is activated (at startup or with the reload above), the server copies its settings, including any passwords or keys it contains, into the database. Settings saved in the web app before the file was used are replaced. A server whose file was last activated by an older Frameleaf version, which did not copy it, returns to the settings saved before the file was used; check them in **Settings** after the switch.

#### After a buddy backup recovery

A buddy backup recovery can replace the machine learning settings so that the recovered server does not use the old server's machine learning services. A restart never undoes that:

- **Editing the machine learning settings in the file and restarting** does not use the edited file. The server starts on the settings from the last time the file was used and logs why. Put the previous machine learning settings back in the file and restart. To change them, edit the file while the server is running and use the reload above.
- **If the database copy of the settings no longer keeps the recovered machine learning settings,** the server logs why and does not start after the variable is removed, or after the file becomes unusable. Set the variable again, or put back the file the server last used, and restart.

### Step 1 - Create a new config file

In JSON format, create a new config file (e.g. `frameleaf-config.json`) and put it in a location mounted in the container that can be accessed by Frameleaf.
YAML-formatted config files are also supported.
Part of the default configuration looks like this (the file can hold any setting; **Copy as text** below gives the complete current configuration):

<details>
<summary>frameleaf-config.json</summary>

```json
{
  "backup": {
    "database": {
      "cronExpression": "0 02 * * *",
      "enabled": true,
      "keepLastAmount": 14
    },
    "schedule": {
      "cronExpression": ""
    }
  },
  "ffmpeg": {
    "accel": "disabled",
    "accelDecode": true,
    "softwareFallback": [],
    "acceptedAudioCodecs": ["aac", "mp3", "opus"],
    "acceptedContainers": ["mov", "ogg", "webm"],
    "acceptedVideoCodecs": ["h264"],
    "bframes": -1,
    "cqMode": "auto",
    "crf": 23,
    "gopSize": 0,
    "maxBitrate": "0",
    "preferredHwDevice": "auto",
    "preset": "ultrafast",
    "refs": 0,
    "targetAudioCodec": "aac",
    "targetResolution": "1080",
    "targetVideoCodec": "h264",
    "temporalAQ": false,
    "threads": 0,
    "tonemap": "hable",
    "transcode": "required",
    "twoPass": false
  },
  "image": {
    "colorspace": "p3",
    "extractEmbedded": false,
    "fullsize": {
      "enabled": false,
      "format": "jpeg",
      "quality": 80
    },
    "preview": {
      "format": "jpeg",
      "quality": 80,
      "size": 1440
    },
    "thumbnail": {
      "format": "webp",
      "quality": 80,
      "size": 250
    }
  },
  "job": {
    "backgroundTask": {
      "concurrency": 5
    },
    "faceDetection": {
      "concurrency": 2
    },
    "library": {
      "concurrency": 5
    },
    "metadataExtraction": {
      "concurrency": 5
    },
    "migration": {
      "concurrency": 5
    },
    "notifications": {
      "concurrency": 5
    },
    "ocr": {
      "concurrency": 1
    },
    "search": {
      "concurrency": 5
    },
    "sidecar": {
      "concurrency": 5
    },
    "smartSearch": {
      "concurrency": 2
    },
    "thumbnailGeneration": {
      "concurrency": 3
    },
    "videoConversion": {
      "concurrency": 1
    }
  },
  "library": {
    "scan": {
      "cronExpression": "0 0 * * *",
      "enabled": true
    },
    "watch": {
      "enabled": false
    }
  },
  "logging": {
    "enabled": true,
    "level": "log"
  },
  "machineLearning": {
    "availabilityChecks": {
      "enabled": true,
      "interval": 30000,
      "timeout": 2000
    },
    "clip": {
      "enabled": true,
      "modelName": "ViT-B-16-SigLIP-384__webli"
    },
    "duplicateDetection": {
      "enabled": true,
      "maxDistance": 0.01
    },
    "enabled": true,
    "facialRecognition": {
      "enabled": true,
      "maxDistance": 0.5,
      "minFaces": 3,
      "minScore": 0.7,
      "modelName": "buffalo_l"
    },
    "ocr": {
      "documentFields": false,
      "enabled": true,
      "maxResolution": 736,
      "minDetectionScore": 0.5,
      "minRecognitionScore": 0.8,
      "modelName": "PP-OCRv5_mobile"
    },
    "urls": ["http://frameleaf-machine-learning:3003"]
  },
  "map": {
    "darkStyle": "https://tiles.frameleaf.cloud/v1/style/dark.json",
    "enabled": true,
    "lightStyle": "https://tiles.frameleaf.cloud/v1/style/light.json"
  },
  "metadata": {
    "faces": {
      "import": false
    }
  },
  "newVersionCheck": {
    "enabled": false,
    "channel": "stable"
  },
  "nightlyTasks": {
    "clusterNewFaces": true,
    "databaseCleanup": true,
    "days": [0, 1, 2, 3, 4, 5, 6],
    "emptyTrash": true,
    "generateMemories": true,
    "missingThumbnails": true,
    "startTime": "00:00",
    "steps": {
      "cleanup": "nightly",
      "fileChecks": "nightly",
      "folders": "nightly",
      "icloud": "nightly"
    },
    "stopTime": "06:00",
    "syncQuotaUsage": true,
    "weeklyDay": 0
  },
  "notifications": {
    "smtp": {
      "enabled": false,
      "from": "",
      "replyTo": "",
      "transport": {
        "host": "",
        "ignoreCert": false,
        "password": "",
        "port": 587,
        "secure": false,
        "username": ""
      }
    }
  },
  "oauth": {
    "autoLaunch": false,
    "autoRegister": true,
    "buttonText": "Sign in with your provider",
    "clientId": "",
    "clientSecret": "",
    "defaultStorageQuota": null,
    "enabled": false,
    "issuerUrl": "",
    "endSessionEndpoint": "",
    "mobileOverrideEnabled": false,
    "mobileRedirectUri": "",
    "profileSigningAlgorithm": "none",
    "roleClaim": "frameleaf_role",
    "scope": "openid email profile",
    "signingAlgorithm": "RS256",
    "storageLabelClaim": "preferred_username",
    "storageQuotaClaim": "frameleaf_quota",
    "timeout": 30000,
    "tokenEndpointAuthMethod": "client_secret_post"
  },
  "passwordLogin": {
    "enabled": true
  },
  "reverseGeocoding": {
    "enabled": true
  },
  "server": {
    "externalDomain": "",
    "loginPageMessage": "",
    "publicUsers": true
  },
  "storageTemplate": {
    "enabled": false,
    "hashVerificationEnabled": true,
    "template": "{{y}}/{{y}}-{{MM}}-{{dd}}/{{filename}}"
  },
  "storageWarning": {
    "percent": 90
  },
  "templates": {
    "email": {
      "albumInviteTemplate": "",
      "albumUpdateTemplate": "",
      "welcomeTemplate": ""
    }
  },
  "theme": {
    "customCss": "",
    "customCssEnabled": true
  },
  "trash": {
    "days": 30,
    "enabled": true
  },
  "user": {
    "deleteDelay": 7
  }
}
```

</details>

:::tip
**Settings → Server & updates → Copy settings** has **Copy as text** and **Save to a file**, which give the current configuration without passwords or keys.
So you can just grab it from there, put it into a file and you're pretty much good to go.
:::

### Step 2 - Specify the file location

:::note
If you have any `microservices` workers, they will also need to have the config file mounted to their container.
:::

In your `.env` file, set the variable `FRAMELEAF_CONFIG_FILE` to the path of your config.
For more information, refer to the [Environment Variables](/install/environment-variables.md) section.

:::info Docker Compose
In your `.env` file, the variables `UPLOAD_LOCATION` and `DB_DATA_LOCATION` concern the location on the host.
However, the variable `FRAMELEAF_CONFIG_FILE` concerns the location inside the container, and informs the server container that a configuration file is present.

It is recommended to reuse this variable in your `docker-compose.yml`:

```yaml
volumes:
  - ./frameleaf-config.json:${FRAMELEAF_CONFIG_FILE}
```

:::
