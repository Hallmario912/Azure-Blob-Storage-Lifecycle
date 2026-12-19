# FinOps Report — Project 23: Azure Blob Storage Architecture

**Date:** 2026-12-18  
**Environment:** `rg-blobarch-dev` (`purpose = "temp environment"`, `temporary = "true"`)  
**Region:** `eastus2` (East US 2)  
**Deployment Status:** The lab was deployed, tested, and torn down on 2026-12-18. Terraform reported eight resources destroyed, and Azure confirmed that `rg-blobarch-dev` no longer existed. The figures below are estimates for a deployed lab.  
**Pricing Basis:** Approximate standard Azure retail Pay-As-You-Go rates (USD, first tier bracket up to 50 TB). Always verify final quotes in the [Azure Pricing Calculator](https://azure.microsoft.com/pricing/calculator/).

---

## Executive Summary

This architecture is configured for **near-zero baseline cost** during development and testing:

- **Estimated dev/lab cost (1 GB stored, light testing):** **~$0.02/month**
- **Idle compute & private networking cost:** **$0.00/month** (sample web app runs locally; no VM, App Service Plan, NAT Gateway, or Private Endpoint provisioned)
- **Built-in cost guardrails:** `LRS` redundancy, `enable_versioning = false`, 7-day soft delete, and automated lifecycle tiering (`Hot → Cool → Cold → Archive`).

---

## 1. Planned Resource Cost Breakdown

| Terraform Resource | Monthly Base Fee | Billing Meter |
|---|---|---|
| `random_string.suffix` | $0.00 | Local state only |
| `azurerm_resource_group.main` (`rg-blobarch-dev`) | $0.00 | Free Azure container resource |
| `azurerm_role_assignment.deployer_blob_owner[0]` | $0.00 | Azure RBAC / Entra ID included |
| `azurerm_storage_account.main` (`Standard`, `StorageV2`, `LRS`, `Hot`) | **$0.00 idle** | Pay-per-GB stored + operations + egress |
| `azurerm_storage_container.containers["documents"]` | $0.00 | Shares storage account meters |
| `azurerm_storage_container.containers["images"]` | $0.00 | Shares storage account meters |
| `azurerm_storage_container.containers["videos"]` | $0.00 | Shares storage account meters |
| `azurerm_storage_management_policy.lifecycle[0]` | $0.00 rule fee | Only tier-transition write ops billed |

---

## 2. Capacity Rates (`eastus2`, Standard `StorageV2`)

Estimated **USD per GB-month** (first bracket):

| Access Tier | `LRS` *(current default)* | `ZRS` | `GRS` | `GZRS` |
|---|---:|---:|---:|---:|
| **Hot** | ~$0.0184 | ~$0.0230 | ~$0.0368 | ~$0.0414 |
| **Cool** | ~$0.0100 | ~$0.0125 | ~$0.0200 | ~$0.0225 |
| **Cold** | ~$0.0036 | ~$0.0040 | ~$0.0080 | ~$0.0084 |
| **Archive** | ~$0.0020 | *N/A* | ~$0.0040 | *N/A* |

**Redundancy Cost Impact (100 GB in Hot tier):**

| Redundancy | Durability | Est. Monthly Storage | vs. `LRS` |
|---|---|---:|---:|
| **`LRS`** *(default)* | 11 nines | ~$1.84 | Baseline |
| **`ZRS`** | 12 nines | ~$2.30 | +25% |
| **`GRS`** | 16 nines | ~$3.68 | +100% |
| **`GZRS`** | 16 nines | ~$4.14 | +125% |

*(Reminder: Built-in `GRS`/`GZRS` replicates to **one** paired secondary region.)*

---

## 3. Operations, Retrieval & Egress (`eastus2`, `LRS`)

| Charge Type | Hot | Cool | Cold | Archive |
|---|---:|---:|---:|---:|
| **Write Ops** (per 10,000) | ~$0.05 | ~$0.10 | ~$0.18 | ~$0.10 |
| **Read Ops** (per 10,000) | ~$0.004 | ~$0.01 | ~$0.10 | ~$5.00 (Std) / ~$50.00 (High) |
| **Data Write** (per GB) | Free | Free | Free | Free |
| **Data Retrieval** (per GB) | Free | ~$0.01 | ~$0.03 | ~$0.02 (Std) / ~$0.10 (High) |

- **Inbound transfer (uploads):** Free.
- **Outbound transfer (internet egress):** Standard Azure Bandwidth rates apply after the monthly free allowance.
- **Direct SAS uploads/downloads:** Keep server CPU/bandwidth usage off any future web host because bytes flow directly between browser and Blob Storage.

---

## 4. Monthly Scenario Estimates (`eastus2`, `LRS`)

| Scenario | Capacity Mix | Est. Storage / Month | Notes |
|---|---|---:|---|
| **Dev / Temp Lab (1 GB)** | 1 GB Hot | **~$0.02** | Plus <$0.01 for light test ops |
| **Small App (100 GB, Hot only)** | 100 GB Hot | **~$1.84** | Before ops/egress |
| **Small App (100 GB, tiered)** | 20 GB Hot, 30 GB Cool, 30 GB Cold, 20 GB Archive | **~$0.82** | **~55% savings** vs. all-Hot |
| **Growing Archive (1 TB, Hot only)** | 1,000 GB Hot | **~$18.40** | Before ops/egress |
| **Growing Archive (1 TB, tiered)** | 100 GB Hot, 200 GB Cool, 300 GB Cold, 400 GB Archive | **~$5.72** | **~69% savings** vs. all-Hot |

---

## 5. Lifecycle Policy & Early-Deletion Penalty Check

Configured policy (`auto-tier-block-blobs`, `blockBlob` only):

| Day | Transition | Time Spent in Prior Tier | Minimum Retention | Penalty? |
|---:|---|---:|---:|---|
| 0 | Upload → **Hot** | — | None | No |
| 30 | Hot → **Cool** | 30 days in Hot | None | No |
| 90 | Cool → **Cold** | **60 days** in Cool | 30 days | **No** |
| 181 | Cold → **Archive** | **91 days** in Cold | 90 days | **No** *(1-day buffer)* |
| 361+ | Archive (stay) | 180+ days | 180 days | No once ≥180 days |

> **Temp Environment Caveat:** Because this resource group is tagged `purpose = "temp environment"`, deleting a blob (or running `terraform destroy`) **after** it transitions to Cool/Cold/Archive—but **before** completing that tier's minimum retention (30d Cool / 90d Cold / 180d Archive)—triggers a prorated early-deletion fee:
>
> `Early Deletion Fee = Tier Storage Rate × Size (GB) × (Remaining Minimum Days / Minimum Days)`
>
> For a short-lived lab (<30 days), blobs never leave Hot, so early-deletion cost is **$0.00**. If you test lifecycle transitions on sample files, keep them tiny (KB range) so any penalty is sub-cent.

---

## 6. Cost-Avoidance Decisions Built Into Terraform

1. **`replication_type = "LRS"`** — cuts storage cost in half vs. `GRS` for non-production labs.
2. **No Private Endpoint provisioned** — avoids base Private Endpoint hourly fees plus per-GB data processing while testing (add later for production compliance).
3. **`enable_versioning = false`** — prevents accumulating billed copies on every overwrite.
4. **Short soft-delete retention (`7` days)** — protects against accidental deletes without long-term retention bloat.
5. **Local app hosting** — avoids idle App Service / Container Apps / VM charges during development.
6. **Zero shared account keys** — Entra ID + RBAC + User Delegation SAS incur no extra licensing fee over Shared Key.

---

## 7. Tagging, Governance & Actionable Recommendations

- **Current Resource Group Tags:** `environment = "dev"`, `managed_by = "terraform"`, `purpose = "temp environment"`, `temporary = "true"`, `workload = "azure-blob-storage-arch"`.
- **Cost Analysis Filtering:** In Azure Cost Management, filter by tag `purpose = temp environment` or `workload = azure-blob-storage-arch` to track spend.
- **Set a Low-Dollar Budget Alert:** Create an Azure Budget (e.g., `$5/month`) scoped to `rg-blobarch-dev` with email alerts at 50%, 80%, and 100%.
- **Clean Up When Finished:** Run `terraform destroy` inside `infra/` to eliminate all ongoing charges once your lab is done.
- **Before Production Upgrade:**
  - Switch `replication_type` to `ZRS` (+25%) or `GRS`/`GZRS` (+100%–125%) based on RPO/RTO requirements.
  - `archive_after_days = 181` is already set as a 1-day buffer beyond Cold's 90-day minimum to avoid clock/boundary rounding.
  - Consider Azure Storage Reserved Capacity (1-year or 3-year) **only** if steady-state capacity exceeds **100 TB**.
  - Re-evaluate `enable_versioning = true` and a Private Endpoint against your recovery and compliance requirements.
