import dotenv from "dotenv";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BlobSASPermissions,
  BlobServiceClient,
  SASProtocol,
  generateBlobSASQueryParameters,
} from "@azure/storage-blob";
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
} from "@azure/identity";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

const PORT = Number(process.env.PORT || 3000);
const SUBSCRIPTION_ID = process.env.AZURE_SUBSCRIPTION_ID?.trim() || "";
const RESOURCE_GROUP = process.env.AZURE_RESOURCE_GROUP?.trim() || "";
const ACCOUNT_NAME = process.env.AZURE_STORAGE_ACCOUNT_NAME?.trim() || "";
const BLOB_ENDPOINT = (
  process.env.AZURE_STORAGE_BLOB_ENDPOINT?.trim() ||
  (ACCOUNT_NAME ? `https://${ACCOUNT_NAME}.blob.core.windows.net` : "")
).replace(/\/+$/, "");

const ALLOWED_CONTAINERS = (
  process.env.AZURE_STORAGE_CONTAINERS || "documents,images,videos"
)
  .split(",")
  .map((c) => c.trim())
  .filter(Boolean);

const isDev = process.env.NODE_ENV === "development";

// Approximate East US 2 Standard StorageV2 LRS retail rates (USD per GB-month)
const TIER_RATES_PER_GB_MO = {
  Hot: 0.0184,
  Cool: 0.01,
  Cold: 0.0036,
  Archive: 0.002,
};

// Mandatory minimum retention durations before early-deletion fees apply
const TIER_MIN_RETENTION_DAYS = {
  Hot: 0,
  Cool: 30,
  Cold: 90,
  Archive: 180,
};

const TIER_ORDER = { Hot: 0, Cool: 1, Cold: 2, Archive: 3 };
const BYTES_PER_GB = 1024 ** 3;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function createCredential() {
  if (isDev) {
    // Local development only: picks up `az login`, VS Code, or Azure PowerShell credentials.
    return new DefaultAzureCredential();
  }
  // Production (Azure-hosted): deterministic Managed Identity with no fallback chain.
  return process.env.AZURE_CLIENT_ID
    ? new ManagedIdentityCredential(process.env.AZURE_CLIENT_ID)
    : new ManagedIdentityCredential();
}

let credential = null;
let blobServiceClient = null;
if (ACCOUNT_NAME && BLOB_ENDPOINT) {
  credential = createCredential();
  blobServiceClient = new BlobServiceClient(BLOB_ENDPOINT, credential);
} else {
  console.warn(
    "WARNING: AZURE_STORAGE_ACCOUNT_NAME is not set. Copy .env.example to .env and configure it after running Terraform."
  );
}

// Cache the User Delegation Key in memory (valid for 1 hour; refresh when <15 min remain).
let cachedDelegationKey = null;
let cachedDelegationKeyExpiresAt = 0;

async function getDelegationKey() {
  const now = Date.now();
  const minRemainingMs = 15 * 60 * 1000;
  if (cachedDelegationKey && cachedDelegationKeyExpiresAt - now > minRemainingMs) {
    return cachedDelegationKey;
  }
  const startsOn = new Date(now - 5 * 60 * 1000);
  const expiresOn = new Date(now + 60 * 60 * 1000);
  cachedDelegationKey = await blobServiceClient.getUserDelegationKey(
    startsOn,
    expiresOn
  );
  cachedDelegationKeyExpiresAt = expiresOn.getTime();
  return cachedDelegationKey;
}

// Fallback schedule displayed only when ARM policy read is unavailable
const FALLBACK_POLICY = {
  source: "fallback",
  warning:
    "Set AZURE_SUBSCRIPTION_ID and AZURE_RESOURCE_GROUP (with Reader permission) to pull the live policy directly from Azure ARM.",
  lastModifiedTime: null,
  fetchedAt: null,
  rules: [
    {
      name: "auto-tier-block-blobs",
      enabled: true,
      blobTypes: ["blockBlob"],
      prefixMatch: [],
      transitions: [
        {
          action: "tierToCool",
          targetTier: "Cool",
          daysAfterModification: 30,
          minRetentionDays: 30,
        },
        {
          action: "tierToCold",
          targetTier: "Cold",
          daysAfterModification: 90,
          minRetentionDays: 90,
        },
        {
          action: "tierToArchive",
          targetTier: "Archive",
          daysAfterModification: 181,
          minRetentionDays: 180,
        },
      ],
      deleteAfterDays: null,
    },
  ],
  rawPolicy: null,
};

function parseArmRules(rawRules = []) {
  return rawRules.map((rule) => {
    const def = rule.definition || {};
    const filters = def.filters || {};
    const baseBlob = def.actions?.baseBlob || {};
    const transitions = [];

    if (typeof baseBlob.tierToCool?.daysAfterModificationGreaterThan === "number") {
      transitions.push({
        action: "tierToCool",
        targetTier: "Cool",
        daysAfterModification: baseBlob.tierToCool.daysAfterModificationGreaterThan,
        minRetentionDays: TIER_MIN_RETENTION_DAYS.Cool,
      });
    }
    if (typeof baseBlob.tierToCold?.daysAfterModificationGreaterThan === "number") {
      transitions.push({
        action: "tierToCold",
        targetTier: "Cold",
        daysAfterModification: baseBlob.tierToCold.daysAfterModificationGreaterThan,
        minRetentionDays: TIER_MIN_RETENTION_DAYS.Cold,
      });
    }
    if (typeof baseBlob.tierToArchive?.daysAfterModificationGreaterThan === "number") {
      transitions.push({
        action: "tierToArchive",
        targetTier: "Archive",
        daysAfterModification: baseBlob.tierToArchive.daysAfterModificationGreaterThan,
        minRetentionDays: TIER_MIN_RETENTION_DAYS.Archive,
      });
    }
    transitions.sort((a, b) => a.daysAfterModification - b.daysAfterModification);

    const deleteAfterDays =
      typeof baseBlob.delete?.daysAfterModificationGreaterThan === "number"
        ? baseBlob.delete.daysAfterModificationGreaterThan
        : null;

    return {
      name: rule.name,
      enabled: Boolean(rule.enabled),
      blobTypes: filters.blobTypes || [],
      prefixMatch: filters.prefixMatch || [],
      transitions,
      deleteAfterDays,
    };
  });
}

let cachedPolicy = null;
let cachedPolicyAt = 0;

async function fetchLifecyclePolicy(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedPolicy && now - cachedPolicyAt < 60_000) {
    return cachedPolicy;
  }

  if (!credential || !SUBSCRIPTION_ID || !RESOURCE_GROUP || !ACCOUNT_NAME) {
    return { ...FALLBACK_POLICY, fetchedAt: new Date(now).toISOString() };
  }

  try {
    const token = await credential.getToken("https://management.azure.com/.default");
    const url =
      `https://management.azure.com/subscriptions/${encodeURIComponent(SUBSCRIPTION_ID)}` +
      `/resourceGroups/${encodeURIComponent(RESOURCE_GROUP)}` +
      `/providers/Microsoft.Storage/storageAccounts/${encodeURIComponent(ACCOUNT_NAME)}` +
      `/managementPolicies/default?api-version=2023-05-01`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token.token}` },
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `ARM API returned ${response.status}${detail ? `: ${detail.slice(0, 180)}` : ""}`
      );
    }

    const body = await response.json();
    const rawPolicy = body?.properties?.policy || null;
    const rules = parseArmRules(rawPolicy?.rules || []);

    cachedPolicy = {
      source: "azure-arm",
      warning: null,
      lastModifiedTime: body?.properties?.lastModifiedTime || null,
      fetchedAt: new Date(now).toISOString(),
      rules,
      rawPolicy,
    };
    cachedPolicyAt = now;
    return cachedPolicy;
  } catch (err) {
    console.warn("Could not fetch live lifecycle policy from ARM:", err.message);
    return {
      ...FALLBACK_POLICY,
      warning: `Live ARM policy unavailable (${err.message}). Showing project default schedule.`,
      fetchedAt: new Date(now).toISOString(),
    };
  }
}

function matchRuleForBlob(rules, containerName, blobName) {
  const fullPath = `${containerName}/${blobName}`;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.blobTypes.length && !rule.blobTypes.includes("blockBlob")) continue;
    if (
      !rule.prefixMatch.length ||
      rule.prefixMatch.some((prefix) => fullPath.startsWith(prefix))
    ) {
      return rule;
    }
  }
  return null;
}

function enrichBlobLifecycle(blob, containerName, rules) {
  const now = Date.now();
  const size = blob.properties.contentLength ?? 0;
  const sizeGb = size / BYTES_PER_GB;
  const accessTier = blob.properties.accessTier || "Hot";
  const lastModifiedDate = blob.properties.lastModified || null;
  const ageDays = lastModifiedDate
    ? Math.max(0, (now - lastModifiedDate.getTime()) / MS_PER_DAY)
    : 0;

  const tierChangeDate = blob.properties.accessTierChangeTime || lastModifiedDate;
  const daysInCurrentTier = tierChangeDate
    ? Math.max(0, (now - tierChangeDate.getTime()) / MS_PER_DAY)
    : 0;

  const minRetentionDays = TIER_MIN_RETENTION_DAYS[accessTier] ?? 0;
  const remainingRetentionDays = Math.max(0, minRetentionDays - daysInCurrentTier);
  const currentRate = TIER_RATES_PER_GB_MO[accessTier] ?? TIER_RATES_PER_GB_MO.Hot;
  const hotRate = TIER_RATES_PER_GB_MO.Hot;

  const matchedRule = matchRuleForBlob(rules, containerName, blob.name);
  let nextTransition = null;
  let finalTier = accessTier;

  if (matchedRule) {
    const currentOrder = TIER_ORDER[accessTier] ?? 0;
    const futureTransitions = matchedRule.transitions.filter(
      (t) => (TIER_ORDER[t.targetTier] ?? 0) > currentOrder
    );

    if (futureTransitions.length > 0) {
      const next = futureTransitions[0];
      const daysRemaining = Math.max(0, next.daysAfterModification - ageDays);
      const estimatedDate = lastModifiedDate
        ? new Date(lastModifiedDate.getTime() + next.daysAfterModification * MS_PER_DAY).toISOString()
        : null;
      nextTransition = {
        targetTier: next.targetTier,
        daysAfterModification: next.daysAfterModification,
        daysRemaining: Number(daysRemaining.toFixed(1)),
        estimatedDate,
      };
      finalTier = futureTransitions[futureTransitions.length - 1].targetTier;
    } else if (typeof matchedRule.deleteAfterDays === "number") {
      const daysRemaining = Math.max(0, matchedRule.deleteAfterDays - ageDays);
      nextTransition = {
        targetTier: "Delete",
        daysAfterModification: matchedRule.deleteAfterDays,
        daysRemaining: Number(daysRemaining.toFixed(1)),
        estimatedDate: lastModifiedDate
          ? new Date(lastModifiedDate.getTime() + matchedRule.deleteAfterDays * MS_PER_DAY).toISOString()
          : null,
      };
    }
  }

  const finalRate = TIER_RATES_PER_GB_MO[finalTier] ?? currentRate;
  const estimatedPenaltyUsd =
    remainingRetentionDays > 0 && minRetentionDays > 0
      ? sizeGb * currentRate * (remainingRetentionDays / minRetentionDays)
      : 0;

  return {
    container: containerName,
    name: blob.name,
    size,
    contentType: blob.properties.contentType || "application/octet-stream",
    accessTier,
    archiveStatus: blob.properties.archiveStatus || null,
    lastModified: lastModifiedDate ? lastModifiedDate.toISOString() : null,
    ageDays: Number(ageDays.toFixed(1)),
    matchedRuleName: matchedRule?.name || null,
    nextTransition,
    earlyDeletion: {
      minRetentionDays,
      daysInCurrentTier: Number(daysInCurrentTier.toFixed(1)),
      remainingDays: Number(remainingRetentionDays.toFixed(1)),
      isAtRisk: remainingRetentionDays > 0,
      estimatedPenaltyUsd,
    },
    monthlyCostUsd: sizeGb * currentRate,
    monthlyHotBaselineUsd: sizeGb * hotRate,
    monthlyProjectedFinalUsd: sizeGb * finalRate,
  };
}

function validateContainer(containerName) {
  if (!ALLOWED_CONTAINERS.includes(containerName)) {
    const err = new Error(
      `Container "${containerName}" is not allowed. Valid containers: ${ALLOWED_CONTAINERS.join(", ")}`
    );
    err.statusCode = 400;
    throw err;
  }
}

function validateBlobName(rawName) {
  if (typeof rawName !== "string") {
    const err = new Error("Blob name is required.");
    err.statusCode = 400;
    throw err;
  }
  const name = rawName.trim();
  if (!name || name.length > 1024) {
    const err = new Error("Blob name must be between 1 and 1024 characters.");
    err.statusCode = 400;
    throw err;
  }
  if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
    const err = new Error("Invalid blob name.");
    err.statusCode = 400;
    throw err;
  }
  return name;
}

function requireStorage(_req, res, next) {
  if (!blobServiceClient) {
    return res.status(503).json({
      error:
        "Azure Storage is not configured yet. Copy app/.env.example to app/.env using `terraform output app_env_snippet`.",
    });
  }
  next();
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

const app = express();
const jsonParser = express.json({ limit: "1mb" });
app.use(express.static(path.join(__dirname, "public")));

// Config & health endpoint (safe metadata only — never exposes secrets)
app.get("/api/config", (_req, res) => {
  res.json({
    configured: Boolean(blobServiceClient),
    accountName: ACCOUNT_NAME || null,
    resourceGroup: RESOURCE_GROUP || null,
    blobEndpoint: BLOB_ENDPOINT || null,
    authMode: isDev
      ? "Microsoft Entra ID (DefaultAzureCredential - local dev)"
      : "Microsoft Entra ID (ManagedIdentityCredential - production)",
    containers: ALLOWED_CONTAINERS,
    rates: TIER_RATES_PER_GB_MO,
    minRetentionDays: TIER_MIN_RETENTION_DAYS,
  });
});

// Fetch live Azure Storage Lifecycle Management Policy rules via ARM
app.get(
  "/api/lifecycle/policy",
  requireStorage,
  asyncHandler(async (req, res) => {
    const forceRefresh = req.query.refresh === "true";
    const policy = await fetchLifecyclePolicy(forceRefresh);
    res.json({
      ...policy,
      rates: TIER_RATES_PER_GB_MO,
      minRetentionDays: TIER_MIN_RETENTION_DAYS,
    });
  })
);

// Aggregate lifecycle distribution & cost savings across all configured containers
app.get(
  "/api/lifecycle/summary",
  requireStorage,
  asyncHandler(async (req, res) => {
    const forceRefresh = req.query.refresh === "true";
    const policy = await fetchLifecyclePolicy(forceRefresh);

    const byTier = {
      Hot: { count: 0, bytes: 0, ratePerGbMo: TIER_RATES_PER_GB_MO.Hot },
      Cool: { count: 0, bytes: 0, ratePerGbMo: TIER_RATES_PER_GB_MO.Cool },
      Cold: { count: 0, bytes: 0, ratePerGbMo: TIER_RATES_PER_GB_MO.Cold },
      Archive: { count: 0, bytes: 0, ratePerGbMo: TIER_RATES_PER_GB_MO.Archive },
    };
    const byContainer = {};

    let totalBlobs = 0;
    let totalBytes = 0;
    let currentMonthlyCostUsd = 0;
    let hotBaselineMonthlyCostUsd = 0;
    let projectedFinalMonthlyCostUsd = 0;
    let blobsAtEarlyDeletionRisk = 0;

    for (const containerName of ALLOWED_CONTAINERS) {
      const containerClient = blobServiceClient.getContainerClient(containerName);
      byContainer[containerName] = { count: 0, bytes: 0 };

      for await (const blob of containerClient.listBlobsFlat()) {
        const enriched = enrichBlobLifecycle(blob, containerName, policy.rules);
        totalBlobs += 1;
        totalBytes += enriched.size;
        byContainer[containerName].count += 1;
        byContainer[containerName].bytes += enriched.size;

        if (!byTier[enriched.accessTier]) {
          byTier[enriched.accessTier] = {
            count: 0,
            bytes: 0,
            ratePerGbMo: TIER_RATES_PER_GB_MO[enriched.accessTier] ?? TIER_RATES_PER_GB_MO.Hot,
          };
        }
        byTier[enriched.accessTier].count += 1;
        byTier[enriched.accessTier].bytes += enriched.size;

        currentMonthlyCostUsd += enriched.monthlyCostUsd;
        hotBaselineMonthlyCostUsd += enriched.monthlyHotBaselineUsd;
        projectedFinalMonthlyCostUsd += enriched.monthlyProjectedFinalUsd;
        if (enriched.earlyDeletion.isAtRisk) {
          blobsAtEarlyDeletionRisk += 1;
        }
      }
    }

    const projectedSavingsUsd = Math.max(
      0,
      hotBaselineMonthlyCostUsd - projectedFinalMonthlyCostUsd
    );
    const projectedSavingsPercent =
      hotBaselineMonthlyCostUsd > 0
        ? (projectedSavingsUsd / hotBaselineMonthlyCostUsd) * 100
        : 0;

    res.json({
      policySource: policy.source,
      policyWarning: policy.warning,
      totalBlobs,
      totalBytes,
      blobsAtEarlyDeletionRisk,
      byTier,
      byContainer,
      costs: {
        basis: "eastus2 Standard StorageV2 LRS (USD/month)",
        currentMonthlyCostUsd,
        hotBaselineMonthlyCostUsd,
        projectedFinalMonthlyCostUsd,
        projectedSavingsUsd,
        projectedSavingsPercent: Number(projectedSavingsPercent.toFixed(1)),
      },
    });
  })
);

// List containers available to the app
app.get(
  "/api/containers",
  requireStorage,
  asyncHandler(async (_req, res) => {
    const containers = [];
    for (const name of ALLOWED_CONTAINERS) {
      const containerClient = blobServiceClient.getContainerClient(name);
      const exists = await containerClient.exists();
      containers.push({ name, exists });
    }
    res.json({ containers });
  })
);

// List blobs in a container with lifecycle metadata
app.get(
  "/api/containers/:container/blobs",
  requireStorage,
  asyncHandler(async (req, res) => {
    const containerName = req.params.container;
    validateContainer(containerName);
    const policy = await fetchLifecyclePolicy(false);
    const containerClient = blobServiceClient.getContainerClient(containerName);

    const blobs = [];
    for await (const blob of containerClient.listBlobsFlat()) {
      blobs.push(enrichBlobLifecycle(blob, containerName, policy.rules));
    }
    blobs.sort((a, b) => (b.lastModified || "").localeCompare(a.lastModified || ""));
    res.json({ container: containerName, blobs });
  })
);

// Issue short-lived User Delegation SAS URL for direct Browser -> Blob Storage upload
app.post(
  "/api/sas/upload",
  jsonParser,
  requireStorage,
  asyncHandler(async (req, res) => {
    const containerName = req.body?.container;
    validateContainer(containerName);
    const blobName = validateBlobName(req.body?.blobName);
    const contentType =
      typeof req.body?.contentType === "string" && req.body.contentType.trim()
        ? req.body.contentType.trim()
        : "application/octet-stream";

    const delegationKey = await getDelegationKey();
    const startsOn = new Date(Date.now() - 5 * 60 * 1000);
    const expiresOn = new Date(Date.now() + 10 * 60 * 1000);

    const sas = generateBlobSASQueryParameters(
      {
        containerName,
        blobName,
        permissions: BlobSASPermissions.parse("cw"),
        startsOn,
        expiresOn,
        protocol: SASProtocol.Https,
      },
      delegationKey,
      ACCOUNT_NAME
    ).toString();

    const encodedBlobPath = blobName.split("/").map(encodeURIComponent).join("/");
    const uploadUrl = `${BLOB_ENDPOINT}/${encodeURIComponent(containerName)}/${encodedBlobPath}?${sas}`;

    res.json({
      uploadUrl,
      container: containerName,
      blobName,
      contentType,
      expiresOn: expiresOn.toISOString(),
      method: "User Delegation SAS (cw, HTTPS only)",
    });
  })
);

// Issue short-lived User Delegation SAS URL for direct Browser -> Blob Storage download
app.post(
  "/api/sas/download",
  jsonParser,
  requireStorage,
  asyncHandler(async (req, res) => {
    const containerName = req.body?.container;
    validateContainer(containerName);
    const blobName = validateBlobName(req.body?.blobName);

    const delegationKey = await getDelegationKey();
    const startsOn = new Date(Date.now() - 5 * 60 * 1000);
    const expiresOn = new Date(Date.now() + 5 * 60 * 1000);

    const sas = generateBlobSASQueryParameters(
      {
        containerName,
        blobName,
        permissions: BlobSASPermissions.parse("r"),
        startsOn,
        expiresOn,
        protocol: SASProtocol.Https,
        contentDisposition: `attachment; filename="${path.basename(blobName).replace(/["\r\n]/g, "_")}"`,
      },
      delegationKey,
      ACCOUNT_NAME
    ).toString();

    const encodedBlobPath = blobName.split("/").map(encodeURIComponent).join("/");
    const downloadUrl = `${BLOB_ENDPOINT}/${encodeURIComponent(containerName)}/${encodedBlobPath}?${sas}`;

    res.json({
      downloadUrl,
      container: containerName,
      blobName,
      expiresOn: expiresOn.toISOString(),
      method: "User Delegation SAS (r, HTTPS only)",
    });
  })
);

// Proxy upload via API (server-side Entra ID RBAC, max 25 MB)
app.put(
  "/api/containers/:container/blobs",
  requireStorage,
  express.raw({ type: "*/*", limit: "25mb" }),
  asyncHandler(async (req, res) => {
    const containerName = req.params.container;
    validateContainer(containerName);
    const blobName = validateBlobName(req.query.name);

    const contentType = req.headers["content-type"] || "application/octet-stream";
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    const containerClient = blobServiceClient.getContainerClient(containerName);
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);
    await blockBlobClient.uploadData(buffer, {
      blobHTTPHeaders: { blobContentType: contentType },
    });

    res.status(201).json({
      container: containerName,
      blobName,
      size: buffer.length,
      contentType,
      method: "API Proxy (Microsoft Entra ID RBAC)",
    });
  })
);

// Delete a blob via API (Entra ID RBAC)
app.delete(
  "/api/containers/:container/blobs",
  requireStorage,
  asyncHandler(async (req, res) => {
    const containerName = req.params.container;
    validateContainer(containerName);
    const blobName = validateBlobName(req.query.name);

    const containerClient = blobServiceClient.getContainerClient(containerName);
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);
    await blockBlobClient.deleteIfExists();

    res.json({ deleted: true, container: containerName, blobName });
  })
);

// Error handler
app.use((err, _req, res, _next) => {
  const status = err.statusCode || 500;
  console.error(`[${status}]`, err.message);
  const message =
    status === 403
      ? "Access denied (403). Confirm your signed-in identity has Storage Blob Data Owner or Storage Blob Data Contributor + Delegator on the storage account, and wait ~60s for RBAC propagation."
      : err.message || "Unexpected server error.";
  res.status(status).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`Azure Blob Storage Lifecycle Dashboard running at http://localhost:${PORT}`);
  if (ACCOUNT_NAME) {
    console.log(`Target storage account: ${ACCOUNT_NAME} (${BLOB_ENDPOINT})`);
    console.log(`Auth mode: ${isDev ? "DefaultAzureCredential" : "ManagedIdentityCredential"}`);
  }
});
