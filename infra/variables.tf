variable "project_name" {
  description = "Short alphanumeric prefix for naming resources (lowercase letters and numbers only)."
  type        = string
  default     = "blobarch"

  validation {
    condition     = can(regex("^[a-z0-9]{3,12}$", var.project_name))
    error_message = "project_name must be 3-12 lowercase alphanumeric characters."
  }
}

variable "environment" {
  description = "Deployment environment label (e.g., dev, staging, prod)."
  type        = string
  default     = "dev"

  validation {
    condition     = can(regex("^[a-z0-9]{2,8}$", var.environment))
    error_message = "environment must be 2-8 lowercase alphanumeric characters."
  }
}

variable "location" {
  description = "Primary Azure region."
  type        = string
  default     = "eastus2"
}

variable "replication_type" {
  description = <<-EOT
    Azure Storage redundancy type:
    - LRS   : Locally Redundant (cheapest, 11 nines, recommended for dev/test)
    - ZRS   : Zone-Redundant (12 nines, protects against datacenter failure)
    - GRS   : Geo-Redundant (16 nines, primary + 1 paired secondary region)
    - RAGRS : Read-Access Geo-Redundant (read from secondary region)
    - GZRS  : Geo-Zone-Redundant (highest durability, 16 nines)
    - RAGZRS: Read-Access Geo-Zone-Redundant
  EOT
  type        = string
  default     = "LRS"

  validation {
    condition     = contains(["LRS", "ZRS", "GRS", "RAGRS", "GZRS", "RAGZRS"], var.replication_type)
    error_message = "replication_type must be one of: LRS, ZRS, GRS, RAGRS, GZRS, RAGZRS."
  }
}

variable "default_access_tier" {
  description = "Default blob access tier for the storage account (Hot or Cool)."
  type        = string
  default     = "Hot"

  validation {
    condition     = contains(["Hot", "Cool"], var.default_access_tier)
    error_message = "default_access_tier must be either Hot or Cool."
  }
}

variable "container_names" {
  description = "Private blob containers to create (matching the 3 containers in the architecture diagram)."
  type        = list(string)
  default     = ["documents", "images", "videos"]

  validation {
    condition     = alltrue([for c in var.container_names : can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", c))])
    error_message = "Container names must be 3-63 chars of lowercase letters, numbers, and hyphens."
  }
}

variable "enable_lifecycle_policy" {
  description = "Automatically move aging block blobs to Cool (30d), Cold (90d), and Archive (181d) tiers to cut cost."
  type        = bool
  default     = true
}

variable "cool_after_days" {
  description = "Days after last modification before moving block blobs to Cool tier."
  type        = number
  default     = 30
}

variable "cold_after_days" {
  description = "Days after last modification before moving block blobs to Cold tier."
  type        = number
  default     = 90
}

variable "archive_after_days" {
  description = "Days after last modification before moving block blobs to Archive tier (181 gives a 1-day buffer beyond Cold's 90-day minimum)."
  type        = number
  default     = 181
}

variable "enable_versioning" {
  description = "Enable blob versioning (disabled by default to keep storage costs minimal)."
  type        = bool
  default     = false
}

variable "soft_delete_retention_days" {
  description = "Days to retain soft-deleted blobs and containers (1-365)."
  type        = number
  default     = 7

  validation {
    condition     = var.soft_delete_retention_days >= 1 && var.soft_delete_retention_days <= 365
    error_message = "soft_delete_retention_days must be between 1 and 365."
  }
}

variable "allowed_cors_origins" {
  description = "Origins allowed for browser-based direct uploads/downloads using User Delegation SAS tokens."
  type        = list(string)
  default     = ["http://localhost:3000"]
}

variable "allowed_ip_ranges" {
  description = "Optional list of public IPs/CIDRs allowed to access Storage. Leave empty to allow access (still secured by Entra ID + HTTPS)."
  type        = list(string)
  default     = []
}

variable "assign_deployer_rbac" {
  description = "Assign Storage Blob Data Owner to the current Terraform caller so Terraform can manage private containers and local dev can generate User Delegation SAS tokens."
  type        = bool
  default     = true
}

variable "app_principal_object_id" {
  description = "Optional Entra ID object ID of an app service / managed identity / service principal to grant least-privilege blob access."
  type        = string
  default     = ""
}

variable "tags" {
  description = "Tags applied to all Azure resources."
  type        = map(string)
  default = {
    managed_by = "terraform"
    workload   = "azure-blob-storage-arch"
  }
}

variable "resource_group_tags" {
  description = "Additional tags applied specifically to the resource group."
  type        = map(string)
  default = {
    purpose   = "temp environment"
    temporary = "true"
  }
}
