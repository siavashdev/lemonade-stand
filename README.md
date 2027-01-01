# Lemonade Stand

[![Latest Release](https://img.shields.io/github/package-json/v/siavashdev/lemonade-stand/main?label=Latest%20Release&color=4a7d1f)](https://github.com/siavashdev/lemonade-stand/releases/latest)
[![GitHub downloads](https://img.shields.io/github/downloads/siavashdev/lemonade-stand/total?label=GitHub%20downloads&color=22b07d)](https://github.com/siavashdev/lemonade-stand/releases)
[![Release pipeline](https://img.shields.io/github/actions/workflow/status/siavashdev/lemonade-stand/release.yml?label=Release%20pipeline)](https://github.com/siavashdev/lemonade-stand/actions/workflows/release.yml)

![Lemonade Stand](resources/banner.svg)

Lemonade Stand is a desktop AI agent that connects to models served by
[Lemonade](https://github.com/lemonade-sdk/lemonade). Chat with your model, give
it tools through MCP and review the actions it wants to take. You can also
[continue a chat from your phone](docs/USER_GUIDE.md#phone-access) over an opt-in,
encrypted connection on your local network.

## Download and get started

<p align="center">
  <a href="https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Windows-x64.exe">
    <img src="https://img.shields.io/badge/Windows_x64-Download_EXE-4a7d1f?style=for-the-badge" height="26" alt="Download for Windows x64 (EXE)" />
  </a>
  <a href="https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-macOS-arm64.dmg">
    <img src="https://img.shields.io/badge/macOS_Apple_Silicon-Download_DMG-4a7d1f?style=for-the-badge&amp;logo=apple&amp;logoColor=ffffff" height="26" alt="Download for macOS Apple Silicon (DMG)" />
  </a>
  <a href="https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Linux-x64.AppImage">
    <img src="https://img.shields.io/badge/Linux_x64-Download_AppImage-4a7d1f?style=for-the-badge&amp;logo=linux&amp;logoColor=ffffff" height="26" alt="Download for Linux x64 (AppImage)" />
  </a>
</p>

| Platform | CPU architecture | Installer |
| --- | --- | --- |
| Windows | x64 (Intel / AMD) | [EXE setup](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Windows-x64.exe) |
| macOS | ARM64 (Apple Silicon) | [DMG](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-macOS-arm64.dmg) |
| Linux | x64 (Intel / AMD) | [AppImage](https://github.com/siavashdev/lemonade-stand/releases/latest/download/Lemonade-Stand-Linux-x64.AppImage) |

1. Download and run the installer for your platform, or see the
   [latest release](https://github.com/siavashdev/lemonade-stand/releases/latest).
2. Start a [Lemonade server](docs/LEMONADE_SERVER.md) on this computer or
   another machine. GPU and NPU support depend on the server, not this app.
3. Open Lemonade Stand. If your server uses a different address or requires an
   API key, click the server status pill to set it. Choose a model and start
   chatting.

## Demo

[Watch the demo](https://siavashdev.github.io/lemonade-stand/)

## Documentation

- [User guide](docs/USER_GUIDE.md): chats, tools, phone access and troubleshooting.
- [Lemonade server setup](docs/LEMONADE_SERVER.md): native install, Docker and GPU setup.
- [Developer guide](docs/DEVELOPER_GUIDE.md): build from source and explore the architecture.
- [Testing](docs/TESTING.md): local tests, optional evaluations and CI.
- [Releasing](docs/RELEASING.md): maintainer workflow.

Lemonade Stand is licensed under the [Apache License 2.0](LICENSE).<br>
Lemonade Stand is an independent project, not affiliated with or endorsed by
the Lemonade project.
