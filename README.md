# ImpulseWatch GitHub Action

Official CI/CD GitHub Action (`v1` / `v1.1.0`) for **[ImpulseWatch](https://impulsewatch.io)** — automate deploy-safe maintenance windows, release markers, AI post-deploy regression guards, infrastructure setup audits, uptime health gates, and scheduled cron heartbeats directly from GitHub Workflows.

**ImpulseWatch** unifies **5-region quorum uptime** (Post-Quantum mTLS 1.3), **Playwright Chrome synthetics**, **0-credit Live SRE Incident Diagnosis** ("What happened?" + "How to fix it"), **75-vendor Vendor Radar**, **Status Pages v2**, 9-check security, Linux server agents, and cookie-free RUM on flat transparent tiers with **zero per-seat tax**.

**Links:** [Homepage](https://impulsewatch.io) · [Pricing](https://impulsewatch.io/pricing) · [Docs](https://docs.impulsewatch.io) ([GitHub Action Guide](https://docs.impulsewatch.io/developers/sdks#github-action)) · [llms.txt](https://impulsewatch.io/llms.txt)

## Supported Modes (7)

- `maintenance-start` — Open a maintenance window (`name`, `duration_minutes`, `monitor_ids`; outputs `window_id`)
- `maintenance-end` — Close a maintenance window (`window_id`)
- `wait-healthy` — Poll target monitors until all report `up` or `timeout_seconds` elapses (outputs `healthy`)
- `heartbeat-ping` — Send a cron/workflow heartbeat ping (`heartbeat_token`)
- `record-deploy` — Record a release marker (`service`, `environment`, `commit_sha`, `pr_number`, `pr_title`, `author`, `changed_files`, `diff_summary`, `monitor_ids`; outputs `deploy_id`)
- `post-deploy-guard` — Check for open incidents/severe anomalies after rollout (`guard_wait_seconds`, `monitor_ids`, `deploy_id`, `analyze_on_failure`; outputs `healthy`, `brief_id`, `brief_summary`, `severity`, `console_url`)
- `setup-audit` — Audit workspace config files against live monitor telemetry (`config_files`, `config_kind`, `monitor_ids`, `notes`, `fail_on_severity`; outputs `brief_id`, `brief_summary`, `severity`, `console_url`)

## Usage

Pin to the floating major tag `@v1` (currently tracking `v1.1.0`) or pin an exact release (`@v1.1.0`):

```yaml
- name: Open deploy maintenance window
  id: maint
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: maintenance-start
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}
    name: "Deploy ${{ github.sha }}"
    duration_minutes: "10"

- name: Record deploy marker
  id: deploy
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: record-deploy
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}
    service: checkout-api
    environment: production

- name: Verify production monitors are UP
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: wait-healthy
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}
    timeout_seconds: "90"

- name: Post-deploy AI regression guard
  uses: ImpulseHosting/impulsewatch-action@v1
  with:
    action: post-deploy-guard
    api_key: ${{ secrets.IMPULSEWATCH_API_KEY }}
    deploy_id: ${{ steps.deploy.outputs.deploy_id }}
    guard_wait_seconds: "30"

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
