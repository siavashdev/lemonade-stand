# Set up a Lemonade server

Lemonade Stand is a client. Run a Lemonade server (`lemond`) on the same
computer or on another machine you trust. GPU and NPU support depend on the
server and its hardware, not on the Lemonade Stand installer. To use Ollama or
another OpenAI-compatible server instead, see
[Model servers](USER_GUIDE.md#model-servers).

For native installation, see [Lemonade's getting started guide](https://lemonade-server.ai/#getting-started).
Once the server is running, use the server status pill in Lemonade Stand to set
its API URL (typically `http://localhost:13305/api/v1`) and API key, if required.
For model setup and troubleshooting in the app, see the [user guide](USER_GUIDE.md).

## Run with Docker

See the [upstream Docker guide](https://github.com/lemonade-sdk/lemonade/blob/main/docs/guide/install/docker.md)
for supported images and GPU options. This is the PowerShell command:

```powershell
docker run -d `
  --name lemonade-server `
  -p 13305:13305 `
  -v lemonade-cache:/opt/lemonade/.cache/huggingface `
  -v lemonade-llama:/opt/lemonade/llama `
  -v lemonade-data:/opt/lemonade/.cache/lemonade `
  -v lemonade-config:/opt/lemonade/.config/lemonade `
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

`-p 13305:13305` makes the server reachable from other machines on your
network. Use an API key and a firewall there, or use
`-p 127.0.0.1:13305:13305` if only this computer needs it.

When upgrading the container, keep the named volumes so you don't download
models again or lose saved server settings such as model context sizes. Stop
and remove the old container before starting its replacement with the same
volume mappings. This interrupts any active inference.

### Ubuntu with AMD ROCm

Verify that the host has the AMD GPU devices and the `video` and `render`
groups. Use the same volumes as above and pass the GPU devices and group IDs:

```bash
docker run -d \
  --name lemonade-server \
  -p 13305:13305 \
  -v lemonade-cache:/opt/lemonade/.cache/huggingface \
  -v lemonade-llama:/opt/lemonade/llama \
  -v lemonade-data:/opt/lemonade/.cache/lemonade \
  -v lemonade-config:/opt/lemonade/.config/lemonade \
  --device=/dev/kfd \
  --device=/dev/dri \
  --group-add "$(getent group video | cut -d: -f3)" \
  --group-add "$(getent group render | cut -d: -f3)" \
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

If a model download fails with `Permission denied` after upgrading, check the
[upstream Docker guide](https://github.com/lemonade-sdk/lemonade/blob/main/docs/guide/install/docker.md)
for volume ownership changes. If the Docker-managed model volumes are still
owned by root and you're running the image as its default `lemonade` user,
repair those volumes from the running container:

```bash
docker exec -u 0 lemonade-server chown -R lemonade:lemonade \
  /opt/lemonade/.cache/huggingface /opt/lemonade/llama
```

Don't run this command against a bind-mounted Windows cache.

### Reuse a Windows model cache on Ubuntu

To use models already downloaded on a Windows (NTFS) drive, mount its Hugging
Face cache instead of the `lemonade-cache` volume. NTFS only lets your own user
write to it, so the container runs as your user ID and the other volumes must
be owned by it.

Replace `<linux-user>`, `<volume-id>` and `<windows-user>` with your own values.
`lsblk -o NAME,FSTYPE,UUID,MOUNTPOINTS` shows where the drive is mounted.
`1000` is the usual first user ID on Ubuntu; if `id -u` prints something else,
use that instead.

```bash
# one-time, if the volumes already exist and the container is running
docker exec -u 0 lemonade-server chown -R 1000:999 \
  /opt/lemonade/.cache/lemonade /opt/lemonade/.config/lemonade /opt/lemonade/llama
docker rm -f lemonade-server

docker run -d \
  --name lemonade-server \
  --user 1000:999 \
  -p 13305:13305 \
  --tmpfs /run/lemonade:rw,uid=1000,gid=999,mode=0755 \
  -v "/media/<linux-user>/<volume-id>/Users/<windows-user>/.cache/huggingface:/opt/lemonade/.cache/huggingface" \
  -v lemonade-llama:/opt/lemonade/llama \
  -v lemonade-data:/opt/lemonade/.cache/lemonade \
  -v lemonade-config:/opt/lemonade/.config/lemonade \
  --device=/dev/kfd \
  --device=/dev/dri \
  --group-add "$(getent group video  | cut -d: -f3)" \
  --group-add "$(getent group render | cut -d: -f3)" \
  ghcr.io/lemonade-sdk/lemonade-server:latest
```

If the cache isn't writable, check access:

```bash
docker exec lemonade-server sh -c 'id; ls -ldn /opt/lemonade/.cache/huggingface/hub; test -w /opt/lemonade/.cache/huggingface/hub && echo writable || echo not-writable'
```

### Loom on Ubuntu

Some Loom models (for example `Qwen4-35B-A3B-Loom`) need NUMA memory placement
in Docker. If the model crashes before streaming and the **server logs** show
an IREE memory allocation `PERMISSION_DENIED` error, recreate the container
with `--cap-add SYS_NICE` and the same volumes and GPU settings. With Docker
Compose, use `cap_add: [SYS_NICE]`. This grants an additional capability; only
add it when the backend needs it. If the error persists, you can also add
`--security-opt seccomp=unconfined`, which turns off Docker's system call
filtering for this container.
