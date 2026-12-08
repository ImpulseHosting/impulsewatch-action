# ImpulseWatch GitHub Action

Deploy-safe maintenance windows, post-deploy uptime health gates, and scheduled cron heartbeats powered by **ImpulseWatch**.

Docs: https://docs.impulsewatch.io/developers/sdks#github-action

## Usage

```yaml
- name: Open deploy maintenance window
  id: maint
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: maintenance-start
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}
    title: "Deploy ${{ github.sha }}"
    duration_minutes: "10"

- name: Verify production monitors are UP
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: wait-healthy
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}

- name: Close maintenance window
  if: always()
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: maintenance-end
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}
    window_id: ${{ steps.maint.outputs.window_id }}
```

## License

MIT — Practical Objects, LLC dba Impulse Hosting.
