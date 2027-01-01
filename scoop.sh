#!/bin/sh
# Makes hive.json, what Scoop reads, for the hive.exe given:  sh scoop.sh hive.exe 5.1.0 > hive.json
set -e
repo=https://github.com/${GITHUB_REPOSITORY:-Brave-Ayaan/hive}
hash=$(sha256sum "$1" | cut -d' ' -f1)
cat <<END
{
    "version": "$2",
    "description": "All your coding agents in one window: Claude Code, Codex and OpenCode",
    "homepage": "$repo",
    "license": "MIT",
    "notes": [
        "hive needs git: scoop install git",
        "Close hive before you update it."
    ],
    "suggest": {
        "git": "git"
    },
    "architecture": {
        "64bit": {
            "url": "$repo/releases/download/v$2/hive.exe",
            "hash": "$hash"
        }
    },
    "bin": "hive.exe",
    "post_install": "& (Join-Path \$dir 'hive.exe') setup"
}
END
