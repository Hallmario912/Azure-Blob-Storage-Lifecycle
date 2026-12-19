# Azure Blob Storage Architecture (Terraform + Sample App)

![Project 23 Azure Blob Storage Lifecycle with Terraform, showing the Hot, Cool, Cold, and Archive tiers](screenshots/azure-blob-storage-lifecycle-banner.png)

A cost-effective, security-hardened implementation of the **Azure Blob Storage Architecture** diagram using **Terraform**, **Microsoft Entra ID**, **RBAC**, **User Delegation SAS**, and a runnable **Node.js + Express** web app.

## What Runs in Azure vs. Locally

- **In your real Azure environment (pay-as-you-go):**
  - Resource Group (`rg-blobarch-dev`, `eastus2`)
  - Storage account with a generated name. Use the `storage_account_name` Terraform output to find it.
  - Private Containers: `documents`, `images`, `videos`
  - Lifecycle Management Policy: `auto-tier-block-blobs` (`Hot → Cool 30d → Cold 90d → Archive 181d`)
  - RBAC assignment: `Storage Blob Data Owner`
  - Any file you upload shows up directly in the **Azure Portal** under the storage account.
- **On your laptop only (`$0.00` compute cost):**
  - The **Azure Blob Storage Lifecycle Dashboard** (`http://localhost:3000`) runs locally and connects live to Azure over HTTPS using your local `az login` session (`DefaultAzureCredential`).
  - Pulls the live lifecycle policy from Azure Resource Manager (`GET /api/lifecycle/policy`), calculates tier distribution and projected savings (`GET /api/lifecycle/summary`), and shows per-blob age, next transition, and early-deletion penalty risk.

## Architecture Mapping

```mermaid
flowchart LR
  subgraph Clients["Clients / Applications"]
    Browser["Web Browser"]
    API["Sample Express API"]
  end

  subgraph SA["Azure Storage Account (StorageV2, Standard)"]
    subgraph Blob["Blob Service"]
      C1["documents"]
      C2["images"]
      C3["videos"]
    end
    subgraph Sec["Security & Access"]
      Entra["Microsoft Entra ID"]
      RBAC["RBAC (Least Privilege)"]
      SAS["User Delegation SAS"]
    end
    LC["Lifecycle Policy\nHot → Cool → Cold → Archive"]
  end

  Red["Redundancy\nDefault: LRS (cheapest)\nOptional: ZRS / GRS / GZRS"]

  Browser -- "HTTPS (direct SAS PUT/GET)" --> Blob
  Browser -- "HTTP on localhost (REST API)" --> API
  API -- "HTTPS (Entra ID)" --> Blob
  Sec --- Blob
  Blob --- LC
  SA --> Red
```

### Improvements Over the Reference Diagram
- **Microsoft Entra ID** replaces the legacy "Azure AD" label.
- **No shared account keys** (`shared_access_key_enabled = false`) — all access uses **Entra ID + RBAC** and short-lived **User Delegation SAS** tokens.
- **Redundancy:** The lab defaults to locally redundant storage (`LRS`). Geo-redundant options replicate to one paired secondary region.
- **Lifecycle policy:** Block blobs become eligible for Cool, Cold, and Archive when more than 30, 90, and 181 days have elapsed since their last modification, respectively. Azure applies eligible transitions during periodic policy runs. [Azure lifecycle policy execution](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-overview#policy-execution)

## Project Structure

```text
Project 23 - azure-blob-storage-arch/
├── FINOPS.md                     # Cost estimates, tier pricing, lifecycle penalty check & recommendations
├── screenshots/                  # Project banner and lab results
├── infra/
│   ├── versions.tf               # Terraform >= 1.6, azurerm ~> 4.14 (storage_use_azuread = true)
│   ├── variables.tf              # Configurable redundancy, containers, lifecycle, CORS, RBAC
│   ├── main.tf                   # Resource Group, Storage Account, RBAC, Containers, Lifecycle
│   ├── outputs.tf                # Endpoints + ready-to-use .env snippet
│   └── terraform.tfvars.example  # Cheapest recommended defaults (LRS)
└── app/
    ├── package.json              # Express + @azure/storage-blob + @azure/identity
    ├── .env.example              # App configuration template
    ├── server.js                 # REST API + User Delegation SAS + Entra ID auth
    └── public/                   # Single-page UI (containers, SAS/API upload, list, download, delete)
```

## Cost Recommendation (Why LRS?)

| Setting | Default Here | Why |
|---|---|---|
| Storage Tier | `Standard` (`StorageV2`) | Lowest-cost general-purpose tier |
| Redundancy | `LRS` (11 nines) | Cheapest redundancy option (ideal for dev/test) |
| Versioning | `false` | Avoids paying for old overwritten blob copies |
| Soft Delete | `7` days | Low-cost protection against accidental deletes |
| Lifecycle Tiers | Cool (30d) → Cold (90d) → Archive (181d) | Automatically lowers storage cost over time |
| Compute / Networking | Run app locally | Zero idle cost (no VM, App Service Plan, or Private Endpoint fee) |

The Archive tier is supported with `LRS`, `GRS`, and `RAGRS`. Before switching `replication_type` to `ZRS`, `GZRS`, or `RAGZRS`, remove the Archive action from the policy in `infra/main.tf` to keep Cool and Cold tiering. To turn off all automatic tiering, set `enable_lifecycle_policy = false` instead. [Azure redundancy and tier support](https://learn.microsoft.com/en-us/azure/storage/common/storage-redundancy#summary-of-redundancy-options)

See the full **[FinOps Report (`FINOPS.md`)](FINOPS.md)** for `eastus2` capacity/transaction pricing, 1 GB vs. 100 GB vs. 1 TB scenario estimates, early-deletion penalty analysis, and governance recommendations (~**$0.02/month** estimated for a 1 GB dev lab; **$0.00** idle compute/networking).

## Prerequisites

- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) (`az login`)
- [Terraform](https://developer.hashicorp.com/terraform/install) >= 1.6
- [Node.js](https://nodejs.org/) 22 or later, as required by the Azure SDK dependencies in `app/package-lock.json`

## Quick Start

### 1. Deploy the Azure Infrastructure (Terraform)

Run these commands in PowerShell from the Project 23 folder.

```powershell
az login
# Required by azurerm v4.x if ARM_SUBSCRIPTION_ID is not already set globally
$env:ARM_SUBSCRIPTION_ID = (az account show --query id -o tsv)

Set-Location .\infra
if (-not (Test-Path terraform.tfvars)) {
    Copy-Item terraform.tfvars.example terraform.tfvars
}
terraform init
terraform plan
terraform apply
```

> **Note:** On the very first `terraform apply`, creating the containers depends on the `Storage Blob Data Owner` RBAC assignment. If Azure RBAC takes a minute to propagate and container creation returns `403`, wait ~60 seconds and re-run `terraform apply`.

### 2. Configure and Run the Sample Web App

```powershell
Set-Location ..\app
terraform -chdir=..\infra output -raw app_env_snippet | Set-Content .env
npm.cmd ci
npm.cmd start
```

*(Uses `npm.cmd` in case Windows PowerShell execution policy blocks `npm.ps1`.)*

Open `http://localhost:3000` in your browser. You can:
- View the **Live Lifecycle Timeline & Rules** from Azure Resource Manager and inspect the raw policy JSON. The dashboard's **Next Transition** value is an estimate.
- Monitor **Tier Distribution**, **Est. Cost / Mo**, **Projected Savings**, and per-blob **Age / Next Transition / Early-Deletion Risk**
- Switch between the **documents**, **images**, and **videos** containers (with live blob counts & sizes)
- Upload directly from the browser using a short-lived **User Delegation SAS** (`cw`, HTTPS-only) or through the **API proxy** using **Entra ID RBAC**
- Download blobs via a 5-minute read **User Delegation SAS** (`r`, HTTPS-only) and delete blobs via **Entra ID RBAC**

### 3. Tear Down the Lab

Stop the app with `Ctrl+C` and run these commands from `app/`. Review the destroy plan before confirming. This deletes the Azure resources and uploaded blobs. Early-deletion charges can apply to blobs that moved to a cooler tier during the lab.

```powershell
Set-Location ..\infra
terraform destroy
```

## Lab Results

### Lifecycle policy and storage redundancy

The dashboard read the enabled `auto-tier-block-blobs` rule from Azure Resource Manager. The rule applies to block blobs across all containers. Each threshold counts from the blob’s last modification.

| Time since last modification | Policy action |
| --- | --- |
| More than 30 days | Move to Cool |
| More than 90 days | Move to Cold |
| More than 181 days | Move to Archive |

![Dashboard showing the enabled lifecycle rule and its three thresholds before the first upload](screenshots/lifecycle-dashboard.png)

In **Azure portal → Storage account → Redundancy**, I confirmed that the account used locally redundant storage (LRS) in East US 2.

![Azure showing locally redundant storage and an available primary location in East US 2](screenshots/local-redundancy-lrs.png)

### Two upload paths

**Direct browser upload.** The browser uploaded a JPG to `documents` using a user delegation SAS. The dashboard listed the new blob in Hot and projected its next move to Cool.

![Successful SAS upload and the Hot tier shown in the blob list](screenshots/blob-upload-and-status.png)

**API proxy upload.** I switched to the API proxy and uploaded a Word document to the same container. The server used Microsoft Entra ID and Azure RBAC for storage access.

![API proxy confirming the Word document upload to documents](screenshots/api-proxy-upload.png)

### Manual tier changes

I tested tier changes on one 33-byte blob, `api-proxy-test-3a25d1fc.txt`. The lab verified the policy configuration above. It ended before the blobs reached the automatic transition thresholds.

**Baseline.** In **Storage account → Containers → documents**, all five blobs showed **Hot (Inferred)**.

![Five Hot blobs with the 33-byte test file selected](screenshots/blob-tier-before-hot.png)

**Change tier.** I opened the selected blob’s **Change tier** dialog and chose **Cool**. Azure displayed a warning about possible additional charges.

| Original tier | Selected tier |
| --- | --- |
| ![Change tier dialog showing Hot (Inferred)](screenshots/blob-tier-dialog-hot.png) | ![Cool selected with a notice about possible charges](screenshots/blob-tier-dialog-cool.png) |

**First result.** Azure showed the test blob in Cool. The other four blobs remained in Hot.

![Container listing with one Cool blob and four Hot blobs](screenshots/blob-tier-after-cool.png)

**Second result.** I moved the same blob to Cold and verified the new tier in the container listing.

![The same 33-byte test blob in Cold](screenshots/blob-tier-after-cold.png)

**Cleanup.** Azure confirmed the lab resource group was deleted after testing.

## Production Hardening Checklist

When moving from local development to Azure hosting such as App Service or Container Apps, complete these steps first.

1. Put the dashboard and API behind user authentication and enforce authorization on the API routes, including upload, download-link generation, and delete. The sample relies on the server's Azure identity for storage operations.
2. Enable a **managed identity** on the host and set `app_principal_object_id` in `terraform.tfvars`. Terraform grants `Storage Blob Data Contributor` and `Storage Blob Delegator`. To show the live policy, also grant the identity `Microsoft.Storage/storageAccounts/managementPolicies/read`, for example through the **Reader** role scoped to the storage account. [Azure management permissions](https://learn.microsoft.com/en-us/azure/storage/common/authorization-resource-provider)
3. Set `NODE_ENV=production` so `server.js` uses `ManagedIdentityCredential`. Set `AZURE_CLIENT_ID` for a user-assigned identity.
4. Choose a `replication_type` that supports the access tiers you plan to use.
5. Set `allowed_cors_origins` to your production HTTPS domains.
6. Restrict storage network access with `allowed_ip_ranges` or a private endpoint. For direct SAS transfers, the browser also needs network access to the Blob endpoint.
7. Set `assign_deployer_rbac = false` once CI/CD or a dedicated identity manages containers.
