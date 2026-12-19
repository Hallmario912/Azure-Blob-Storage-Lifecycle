const state = {
  configured: false,
  containers: [],
  activeContainer: null,
  containerStats: {},
  rates: { Hot: 0.0184, Cool: 0.01, Cold: 0.0036, Archive: 0.002 },
  minRetentionDays: { Hot: 0, Cool: 30, Cold: 90, Archive: 180 },
};

const statusBadge = document.getElementById("statusBadge");
const metaAccount = document.getElementById("metaAccount");
const metaRg = document.getElementById("metaRg");
const metaEndpoint = document.getElementById("metaEndpoint");
const metaAuth = document.getElementById("metaAuth");
const setupBanner = document.getElementById("setupBanner");

const kpiTotalBlobs = document.getElementById("kpiTotalBlobs");
const kpiEarlyRisk = document.getElementById("kpiEarlyRisk");
const kpiTotalSize = document.getElementById("kpiTotalSize");
const kpiCurrentCost = document.getElementById("kpiCurrentCost");
const kpiHotBaseline = document.getElementById("kpiHotBaseline");
const kpiProjectedCost = document.getElementById("kpiProjectedCost");
const kpiSavings = document.getElementById("kpiSavings");

const policySourceBadge = document.getElementById("policySourceBadge");
const policyWarning = document.getElementById("policyWarning");
const timelineTrack = document.getElementById("timelineTrack");
const rulesList = document.getElementById("rulesList");
const rawPolicyDetails = document.getElementById("rawPolicyDetails");
const rawPolicyPre = document.getElementById("rawPolicyPre");

const tierBar = document.getElementById("tierBar");
const tierCards = document.getElementById("tierCards");

const containerTabs = document.getElementById("containerTabs");
const activeContainerPill = document.getElementById("activeContainerPill");
const uploadForm = document.getElementById("uploadForm");
const fileInput = document.getElementById("fileInput");
const uploadBtn = document.getElementById("uploadBtn");
const activityLog = document.getElementById("activityLog");
const refreshAllBtn = document.getElementById("refreshAllBtn");
const refreshBtn = document.getElementById("refreshBtn");
const blobTableBody = document.getElementById("blobTableBody");

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, i);
  return `${value >= 10 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

function formatUsd(amount) {
  if (!amount || amount <= 0) return "$0.00";
  if (amount < 0.0001) return "< $0.0001";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

function showLog(message, kind = "ok") {
  activityLog.textContent = message;
  activityLog.className = `status-msg ${kind === "error" ? "status-error" : "status-ok"}`;
}

async function readJson(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function makeEmptyRow(message) {
  const tr = document.createElement("tr");
  const td = document.createElement("td");
  td.colSpan = 8;
  td.className = "empty";
  td.textContent = message;
  tr.append(td);
  return tr;
}

function renderPolicy(policy) {
  if (policy.source === "azure-arm") {
    policySourceBadge.textContent = "Live from Azure ARM";
    policySourceBadge.className = "badge badge-ok";
  } else {
    policySourceBadge.textContent = "Default Schedule (Fallback)";
    policySourceBadge.className = "badge badge-warn";
  }

  if (policy.warning) {
    policyWarning.textContent = policy.warning;
    policyWarning.classList.remove("hidden");
  } else {
    policyWarning.classList.add("hidden");
  }

  // Timeline stages from first enabled rule
  timelineTrack.replaceChildren();
  const activeRule = (policy.rules || []).find((r) => r.enabled) || policy.rules?.[0];
  const stages = [
    {
      cls: "stage-hot",
      day: "Day 0",
      title: "Hot",
      meta: `$${state.rates.Hot.toFixed(4)}/GB-mo • No min retention`,
    },
  ];

  if (activeRule) {
    for (const t of activeRule.transitions || []) {
      const rate = state.rates[t.targetTier];
      stages.push({
        cls: `stage-${t.targetTier.toLowerCase()}`,
        day: `Day ${t.daysAfterModification}`,
        title: t.targetTier,
        meta: `${rate ? `$${rate.toFixed(4)}/GB-mo • ` : ""}${t.minRetentionDays}d min retention`,
      });
    }
    if (typeof activeRule.deleteAfterDays === "number") {
      stages.push({
        cls: "stage-delete",
        day: `Day ${activeRule.deleteAfterDays}`,
        title: "Delete",
        meta: "Permanent removal",
      });
    }
  }

  stages.forEach((stage, idx) => {
    if (idx > 0) {
      const arrow = document.createElement("div");
      arrow.className = "timeline-arrow";
      arrow.textContent = "→";
      timelineTrack.append(arrow);
    }
    const box = document.createElement("div");
    box.className = `timeline-stage ${stage.cls}`;
    const day = document.createElement("span");
    day.className = "stage-day";
    day.textContent = stage.day;
    const title = document.createElement("span");
    title.className = "stage-title";
    title.textContent = stage.title;
    const meta = document.createElement("span");
    meta.className = "stage-meta";
    meta.textContent = stage.meta;
    box.append(day, title, meta);
    timelineTrack.append(box);
  });

  // Rule list cards
  rulesList.replaceChildren();
  for (const rule of policy.rules || []) {
    const item = document.createElement("div");
    item.className = "rule-item";

    const header = document.createElement("div");
    header.className = "rule-header";
    const name = document.createElement("strong");
    name.textContent = rule.name;
    const badge = document.createElement("span");
    badge.className = `badge ${rule.enabled ? "badge-ok" : "badge-muted"}`;
    badge.textContent = rule.enabled ? "Enabled" : "Disabled";
    header.append(name, badge);

    const actionsText = (rule.transitions || [])
      .map((t) => `${t.targetTier} after ${t.daysAfterModification}d`)
      .join(" → ");
    const deleteText =
      typeof rule.deleteAfterDays === "number"
        ? `${actionsText ? " → " : ""}Delete after ${rule.deleteAfterDays}d`
        : "";

    const meta = document.createElement("div");
    meta.className = "rule-meta";
    const types = rule.blobTypes?.length ? rule.blobTypes.join(", ") : "all blobs";
    const prefixes = rule.prefixMatch?.length
      ? `Prefixes: ${rule.prefixMatch.join(", ")}`
      : "Applies to all containers";
    meta.textContent = `${types} • ${prefixes} • ${actionsText || "No transitions"}${deleteText}`;

    item.append(header, meta);
    rulesList.append(item);
  }

  if (policy.rawPolicy) {
    rawPolicyDetails.classList.remove("hidden");
    rawPolicyPre.textContent = JSON.stringify(policy.rawPolicy, null, 2);
  } else {
    rawPolicyDetails.classList.add("hidden");
  }
}

function renderSummary(summary) {
  state.containerStats = summary.byContainer || {};
  kpiTotalBlobs.textContent = String(summary.totalBlobs ?? 0);
  kpiEarlyRisk.textContent =
    summary.blobsAtEarlyDeletionRisk > 0
      ? `${summary.blobsAtEarlyDeletionRisk} blob(s) inside min-retention window`
      : "0 blobs at early-deletion risk";

  kpiTotalSize.textContent = formatBytes(summary.totalBytes || 0);
  kpiCurrentCost.textContent = formatUsd(summary.costs.currentMonthlyCostUsd);
  kpiHotBaseline.textContent = `All-Hot baseline: ${formatUsd(summary.costs.hotBaselineMonthlyCostUsd)}`;
  kpiProjectedCost.textContent = formatUsd(summary.costs.projectedFinalMonthlyCostUsd);

  if (summary.costs.projectedSavingsPercent > 0) {
    kpiSavings.textContent = `Est. ${summary.costs.projectedSavingsPercent}% savings after tiering`;
  } else {
    kpiSavings.textContent = "Upload blobs to preview savings";
  }

  // Tier bar & cards
  tierBar.replaceChildren();
  tierCards.replaceChildren();
  const order = ["Hot", "Cool", "Cold", "Archive"];
  const totalBytes = summary.totalBytes || 0;

  for (const tier of order) {
    const entry = summary.byTier?.[tier] || {
      count: 0,
      bytes: 0,
      ratePerGbMo: state.rates[tier] || 0,
    };
    const pct = totalBytes > 0 ? (entry.bytes / totalBytes) * 100 : 0;

    if (pct > 0) {
      const seg = document.createElement("div");
      seg.className = `tier-bar-seg seg-${tier.toLowerCase()}`;
      seg.style.width = `${Math.max(pct, 2)}%`;
      seg.title = `${tier}: ${formatBytes(entry.bytes)} (${pct.toFixed(1)}%)`;
      tierBar.append(seg);
    }

    const card = document.createElement("div");
    card.className = `tier-card tier-${tier.toLowerCase()}`;
    const title = document.createElement("strong");
    title.textContent = `${tier} — ${entry.count} blob${entry.count === 1 ? "" : "s"}`;
    const size = document.createElement("small");
    size.textContent = `${formatBytes(entry.bytes)} (${pct.toFixed(1)}%)`;
    const rate = document.createElement("small");
    rate.textContent = `$${(entry.ratePerGbMo ?? 0).toFixed(4)}/GB-mo • ${state.minRetentionDays[tier] ?? 0}d min`;
    card.append(title, size, rate);
    tierCards.append(card);
  }

  renderContainers();
}

function renderContainers() {
  containerTabs.replaceChildren();
  state.containers.forEach((name, idx) => {
    const stats = state.containerStats[name] || { count: 0, bytes: 0 };
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `container-tab${name === state.activeContainer ? " active" : ""}`;

    const dot = document.createElement("span");
    dot.className = `bucket-dot bucket-${idx % 3}`;

    const text = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = name;
    const sub = document.createElement("small");
    sub.textContent = `${stats.count} blob${stats.count === 1 ? "" : "s"} • ${formatBytes(stats.bytes)}`;
    text.append(title, sub);

    btn.append(dot, text);
    btn.addEventListener("click", () => {
      state.activeContainer = name;
      activeContainerPill.textContent = name;
      renderContainers();
      loadBlobs();
    });
    containerTabs.append(btn);
  });
}

async function loadLifecycle(forceRefresh = false) {
  if (!state.configured) return;
  const qs = forceRefresh ? "?refresh=true" : "";
  try {
    const [policyRes, summaryRes] = await Promise.all([
      fetch(`/api/lifecycle/policy${qs}`),
      fetch(`/api/lifecycle/summary${qs}`),
    ]);
    const [policy, summary] = await Promise.all([
      readJson(policyRes),
      readJson(summaryRes),
    ]);
    renderPolicy(policy);
    renderSummary(summary);
  } catch (err) {
    policySourceBadge.textContent = "Error loading policy";
    policySourceBadge.className = "badge badge-warn";
    showLog(err.message, "error");
  }
}

async function loadBlobs() {
  if (!state.configured || !state.activeContainer) {
    blobTableBody.replaceChildren(
      makeEmptyRow("Configure app/.env after running Terraform to list blobs.")
    );
    return;
  }

  blobTableBody.replaceChildren(makeEmptyRow("Loading blobs…"));
  try {
    const res = await fetch(
      `/api/containers/${encodeURIComponent(state.activeContainer)}/blobs`
    );
    const data = await readJson(res);
    blobTableBody.replaceChildren();

    if (!data.blobs.length) {
      blobTableBody.append(
        makeEmptyRow(`No blobs in "${state.activeContainer}" yet. Upload one above.`)
      );
      return;
    }

    for (const blob of data.blobs) {
      const tr = document.createElement("tr");

      const nameTd = document.createElement("td");
      nameTd.textContent = blob.name;

      const sizeTd = document.createElement("td");
      sizeTd.textContent = formatBytes(blob.size);

      const tierTd = document.createElement("td");
      const tierSpan = document.createElement("span");
      tierSpan.className = `tier-tag tag-${blob.accessTier.toLowerCase()}`;
      tierSpan.textContent = blob.archiveStatus
        ? `${blob.accessTier} (${blob.archiveStatus})`
        : blob.accessTier;
      tierTd.append(tierSpan);

      const ageTd = document.createElement("td");
      ageTd.textContent = `${blob.ageDays}d`;

      const nextTd = document.createElement("td");
      if (blob.nextTransition) {
        nextTd.textContent = `→ ${blob.nextTransition.targetTier} in ${blob.nextTransition.daysRemaining}d`;
      } else {
        nextTd.textContent = "Final tier";
      }

      const retTd = document.createElement("td");
      const retSpan = document.createElement("span");
      if (blob.earlyDeletion?.isAtRisk) {
        retSpan.className = "risk-warn";
        retSpan.textContent = `${blob.earlyDeletion.remainingDays}d left (${formatUsd(blob.earlyDeletion.estimatedPenaltyUsd)} max penalty)`;
      } else {
        retSpan.className = "risk-ok";
        retSpan.textContent =
          blob.earlyDeletion?.minRetentionDays > 0 ? "Min met (No penalty)" : "None (Hot)";
      }
      retTd.append(retSpan);

      const costTd = document.createElement("td");
      costTd.textContent = formatUsd(blob.monthlyCostUsd);

      const actionsTd = document.createElement("td");
      const actionsWrap = document.createElement("div");
      actionsWrap.className = "actions-cell";

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "btn btn-secondary btn-small";
      dlBtn.textContent = "Download";
      dlBtn.addEventListener("click", () => downloadBlob(blob.name));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-danger btn-small";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => deleteBlob(blob.name));

      actionsWrap.append(dlBtn, delBtn);
      actionsTd.append(actionsWrap);

      tr.append(nameTd, sizeTd, tierTd, ageTd, nextTd, retTd, costTd, actionsTd);
      blobTableBody.append(tr);
    }
  } catch (err) {
    blobTableBody.replaceChildren(makeEmptyRow(err.message));
  }
}

async function uploadViaSas(file, container) {
  const sasRes = await fetch("/api/sas/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      container,
      blobName: file.name,
      contentType: file.type || "application/octet-stream",
    }),
  });
  const sasData = await readJson(sasRes);

  const putRes = await fetch(sasData.uploadUrl, {
    method: "PUT",
    headers: {
      "x-ms-blob-type": "BlockBlob",
      "x-ms-blob-content-type": sasData.contentType,
      "Content-Type": sasData.contentType,
    },
    body: file,
  });

  if (!putRes.ok) {
    throw new Error(
      `Direct Azure upload failed (${putRes.status}). Verify CORS includes ${window.location.origin}.`
    );
  }
  return sasData.method;
}

async function uploadViaApi(file, container) {
  const res = await fetch(
    `/api/containers/${encodeURIComponent(container)}/blobs?name=${encodeURIComponent(file.name)}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
      },
      body: file,
    }
  );
  const data = await readJson(res);
  return data.method;
}

async function downloadBlob(blobName) {
  try {
    const res = await fetch("/api/sas/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        container: state.activeContainer,
        blobName,
      }),
    });
    const data = await readJson(res);
    window.open(data.downloadUrl, "_blank", "noopener,noreferrer");
    showLog(`Generated short-lived ${data.method} download link for "${blobName}".`);
  } catch (err) {
    showLog(err.message, "error");
  }
}

async function deleteBlob(blobName) {
  if (!window.confirm(`Delete "${blobName}" from "${state.activeContainer}"?`)) return;
  try {
    const res = await fetch(
      `/api/containers/${encodeURIComponent(state.activeContainer)}/blobs?name=${encodeURIComponent(blobName)}`,
      { method: "DELETE" }
    );
    await readJson(res);
    showLog(`Deleted "${blobName}" from "${state.activeContainer}".`);
    await Promise.all([loadBlobs(), loadLifecycle(false)]);
  } catch (err) {
    showLog(err.message, "error");
  }
}

uploadForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.configured) {
    showLog("Configure app/.env first before uploading.", "error");
    return;
  }
  const file = fileInput.files?.[0];
  if (!file) return;

  const mode = new FormData(uploadForm).get("uploadMode");
  uploadBtn.disabled = true;
  uploadBtn.textContent = "Uploading…";

  try {
    const method =
      mode === "api"
        ? await uploadViaApi(file, state.activeContainer)
        : await uploadViaSas(file, state.activeContainer);

    showLog(`Uploaded "${file.name}" to "${state.activeContainer}" via ${method}.`);
    fileInput.value = "";
    await Promise.all([loadBlobs(), loadLifecycle(false)]);
  } catch (err) {
    showLog(err.message, "error");
  } finally {
    uploadBtn.disabled = false;
    uploadBtn.textContent = "Upload to Container";
  }
});

refreshBtn.addEventListener("click", loadBlobs);
refreshAllBtn.addEventListener("click", async () => {
  await Promise.all([loadLifecycle(true), loadBlobs()]);
});

async function init() {
  try {
    const res = await fetch("/api/config");
    const cfg = await readJson(res);

    state.configured = cfg.configured;
    state.containers = cfg.containers || [];
    state.activeContainer = state.containers[0] || null;
    if (cfg.rates) state.rates = cfg.rates;
    if (cfg.minRetentionDays) state.minRetentionDays = cfg.minRetentionDays;

    metaAccount.textContent = cfg.accountName || "Not configured";
    metaRg.textContent = cfg.resourceGroup || "—";
    metaEndpoint.textContent = cfg.blobEndpoint || "—";
    metaAuth.textContent = cfg.authMode;
    activeContainerPill.textContent = state.activeContainer || "—";

    if (cfg.configured) {
      statusBadge.textContent = "Connected Config Ready";
      statusBadge.className = "badge badge-ok";
    } else {
      statusBadge.textContent = "Setup Required";
      statusBadge.className = "badge badge-warn";
      setupBanner.classList.remove("hidden");
      setupBanner.textContent =
        "Run Terraform in infra/, sign in with `az login`, then copy `terraform output -raw app_env_snippet` into app/.env and restart the server.";
    }

    renderContainers();
    await Promise.all([loadLifecycle(false), loadBlobs()]);
  } catch (err) {
    statusBadge.textContent = "API Error";
    statusBadge.className = "badge badge-warn";
    showLog(err.message, "error");
  }
}

init();
