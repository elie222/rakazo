# Sandbox containers in the Aspire dashboard

Result of the spike: **dynamic resources work.** A container made at run time shows in the
dashboard Resources tab, with its state, properties and console log.

## How it works

- `sandboxes` is a custom parent resource in the AppHost (`AddSandboxes`).
- `SandboxResourceWatcher` is a hosted service in the AppHost. It lists containers with the label
  `autobots.sandbox=true`, then follows Docker events for that label (`Docker.DotNet`).
- For each container it makes a `SandboxResource` object that is **not** in the app model, and publishes
  it with `ResourceNotificationService.PublishUpdateAsync`. A `Parent` relationship points to `sandboxes`.
- State: `Running`, `Starting` (created or restarting) or `Exited` (with the exit code).
- Properties: container id, image and every label that starts with `autobots.`.
- Console log: `Containers.GetContainerLogsAsync` streams into `ResourceLoggerService`.
- A removed container is hidden (`IsHidden`).

## How to check

1. Run `aspire run`.
2. `docker run -d --label autobots.sandbox=true --name sb-test alpine sh -c "while true; do date; sleep 2; done"`
3. `sb-test` shows under `sandboxes` as Running. Its log shows the dates.
4. `docker stop sb-test`. The state changes to Exited.

Checked in a scratch AppHost that holds only the sandbox code: the resource update stream showed
`Running` with the parent link, log lines every two seconds, then `Exited` with code 137.

## Limits

- The dashboard shows what the AppHost publishes. Resource state lives in the AppHost process: after
  an AppHost restart the watcher lists the containers again, so nothing is lost.
- Dynamic resources have no dashboard commands (start, stop) and no health checks. Use them for view only.
- Telemetry: the dashboard may link telemetry to a resource by its OTLP service name. A sandbox that
  sends OTLP with `service.name` equal to the container name shows traces and metrics on its resource.
  This is not checked yet. See "Sandbox logs and metrics in Aspire".
- If Docker is not reachable the watcher logs a warning and stops. The rest of the stack runs.
- The Kubernetes computer will need its own watcher. The resource shape stays the same.
