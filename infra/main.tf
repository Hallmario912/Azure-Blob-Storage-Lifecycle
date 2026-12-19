data "azurerm_client_config" "current" {}

resource "random_string" "suffix" {
  length  = 6
  upper   = false
  special = false
}

locals {
  rg_name              = "rg-${var.project_name}-${var.environment}"
  storage_account_name = "st${var.project_name}${var.environment}${random_string.suffix.result}"
  common_tags = merge(var.tags, {
    environment = var.environment
  })
}

# 1. Resource Group
resource "azurerm_resource_group" "main" {
  name     = local.rg_name
  location = var.location
  tags     = merge(local.common_tags, var.resource_group_tags)
}

# 2. Azure Storage Account (Blob Service + Security + Redundancy)
resource "azurerm_storage_account" "main" {
  name                = local.storage_account_name
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  # Cost-optimized defaults: Standard StorageV2 + LRS (configurable to ZRS/GRS/GZRS)
  account_kind             = "StorageV2"
  account_tier             = "Standard"
  account_replication_type = var.replication_type
  access_tier              = var.default_access_tier

  # Security & Access: HTTPS only, TLS 1.2+, Entra ID / RBAC + User Delegation SAS (no shared keys)
  https_traffic_only_enabled      = true
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
  local_user_enabled              = false
  default_to_oauth_authentication = true
  public_network_access_enabled   = true

  blob_properties {
    versioning_enabled = var.enable_versioning

    delete_retention_policy {
      days = var.soft_delete_retention_days
    }

    container_delete_retention_policy {
      days = var.soft_delete_retention_days
    }

    # Allows browsers to PUT/GET blobs directly using short-lived User Delegation SAS URLs
    dynamic "cors_rule" {
      for_each = length(var.allowed_cors_origins) > 0 ? [1] : []
      content {
        allowed_headers    = ["*"]
        allowed_methods    = ["GET", "HEAD", "PUT", "POST", "OPTIONS"]
        allowed_origins    = var.allowed_cors_origins
        exposed_headers    = ["ETag", "x-ms-request-id", "Content-Length", "Content-Type"]
        max_age_in_seconds = 3600
      }
    }
  }

  # Optional IP firewall (only enforced when allowed_ip_ranges is populated)
  dynamic "network_rules" {
    for_each = length(var.allowed_ip_ranges) > 0 ? [1] : []
    content {
      default_action = "Deny"
      ip_rules       = var.allowed_ip_ranges
      bypass         = ["AzureServices"]
    }
  }

  tags = local.common_tags
}

# 3. Microsoft Entra ID RBAC
# Deployer gets Owner so Terraform can manage private containers (incl. ACLs) over Entra ID
# and so local dev can generate User Delegation SAS tokens.
resource "azurerm_role_assignment" "deployer_blob_owner" {
  count                = var.assign_deployer_rbac ? 1 : 0
  scope                = azurerm_storage_account.main.id
  role_definition_name = "Storage Blob Data Owner"
  principal_id         = data.azurerm_client_config.current.object_id
}

# App / Managed Identity gets least privilege: Contributor (blob CRUD) + Delegator (User Delegation SAS).
resource "azurerm_role_assignment" "app_blob_contributor" {
  count                = var.app_principal_object_id != "" ? 1 : 0
  scope                = azurerm_storage_account.main.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = var.app_principal_object_id
}

resource "azurerm_role_assignment" "app_blob_delegator" {
  count                = var.app_principal_object_id != "" ? 1 : 0
  scope                = azurerm_storage_account.main.id
  role_definition_name = "Storage Blob Delegator"
  principal_id         = var.app_principal_object_id
}

# 4. Private Blob Containers (created via Entra ID data-plane; requires RBAC propagation)
resource "azurerm_storage_container" "containers" {
  for_each              = toset(var.container_names)
  name                  = each.value
  storage_account_id    = azurerm_storage_account.main.id
  container_access_type = "private"

  depends_on = [
    azurerm_role_assignment.deployer_blob_owner,
  ]
}

# 5. Lifecycle Management Policy (cost optimization: Hot -> Cool -> Cold -> Archive)
resource "azurerm_storage_management_policy" "lifecycle" {
  count              = var.enable_lifecycle_policy ? 1 : 0
  storage_account_id = azurerm_storage_account.main.id

  rule {
    name    = "auto-tier-block-blobs"
    enabled = true

    filters {
      blob_types = ["blockBlob"]
    }

    actions {
      base_blob {
        tier_to_cool_after_days_since_modification_greater_than    = var.cool_after_days
        tier_to_cold_after_days_since_modification_greater_than    = var.cold_after_days
        tier_to_archive_after_days_since_modification_greater_than = var.archive_after_days
      }
    }
  }
}
