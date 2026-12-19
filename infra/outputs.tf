output "resource_group_name" {
  description = "Name of the created Azure resource group."
  value       = azurerm_resource_group.main.name
}

output "storage_account_name" {
  description = "Globally unique name of the Azure Storage Account."
  value       = azurerm_storage_account.main.name
}

output "blob_endpoint" {
  description = "HTTPS endpoint for the Blob service."
  value       = azurerm_storage_account.main.primary_blob_endpoint
}

output "replication_type" {
  description = "Active storage redundancy type."
  value       = azurerm_storage_account.main.account_replication_type
}

output "container_names" {
  description = "Created private blob containers."
  value       = [for c in azurerm_storage_container.containers : c.name]
}

output "app_env_snippet" {
  description = "Environment variables to copy into app/.env for running the sample web app and API."
  value       = <<-EOT
    AZURE_SUBSCRIPTION_ID=${data.azurerm_client_config.current.subscription_id}
    AZURE_RESOURCE_GROUP=${azurerm_resource_group.main.name}
    AZURE_STORAGE_ACCOUNT_NAME=${azurerm_storage_account.main.name}
    AZURE_STORAGE_BLOB_ENDPOINT=${azurerm_storage_account.main.primary_blob_endpoint}
    AZURE_STORAGE_CONTAINERS=${join(",", [for c in azurerm_storage_container.containers : c.name])}
    PORT=3000
    NODE_ENV=development
  EOT
}
