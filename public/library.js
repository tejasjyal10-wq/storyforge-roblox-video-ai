"use strict";

const $ = id => document.getElementById(id);
let characters = [];
let assets = [];
let activeTab = "characters";

const api = async (url, options = {}) => {
  const response = await fetch("/api/library" + url, {
    headers: { "Content-Type": "application/json" },
    ...options
  });
  const data = await response.json().catch(() => ({ error: "Unexpected server response." }));
  if (!response.ok) throw new Error(data.error || "Library request failed.");
  return data;
};

const note = message => { $("notice").textContent = message || ""; };
const esc = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[character]));

function characterArtworkUrl(character) {
  return character.artwork_url || character.image_url || "";
}

function renderCharacters() {
  const query = $("search").value.toLowerCase();
  const list = characters.filter(character => [
    character.name,
    character.role,
    character.description,
    (character.tags || []).join(" ")
  ].join(" ").toLowerCase().includes(query));

  $("characterCount").textContent = characters.length;
  $("characterGrid").innerHTML = list.length ? list.map(character => {
    const imageUrl = characterArtworkUrl(character);
    const portrait = imageUrl
      ? `<img class="portrait-image" src="${esc(imageUrl)}" alt="${esc(character.name)} artwork" loading="lazy">`
      : esc((character.name || "?").slice(0, 1).toUpperCase());
    return `<article class="character">
      <div class="portrait">${portrait}</div>
      <div class="character-body">
        <h3>${esc(character.name)}</h3>
        <div class="role">${esc(character.role || "Unassigned role")}</div>
        <p>${esc(character.description || "No description added yet.")}</p>
        <div class="tags">${(character.tags || []).map(tag => `<span>${esc(tag)}</span>`).join("")}</div>
        <div class="card-actions"><button data-edit="${esc(character.id)}">EDIT</button><button class="delete" data-delete="${esc(character.id)}">DELETE</button></div>
      </div>
    </article>`;
  }).join("") : '<div class="empty">No characters found. Create your first character to start building your cast.</div>';
}

function renderAssets() {
  $("assetCount").textContent = assets.length;
  const query = $("search").value.toLowerCase();
  const list = assets.filter(asset => [asset.name, asset.asset_type, asset.description].join(" ").toLowerCase().includes(query));
  $("assetList").innerHTML = list.length ? list.map(asset => `<div class="asset-row">
    <div><strong>${esc(asset.name)}</strong><small>${esc(asset.asset_type)} · ${esc(asset.description || "No description")}</small>
    <a href="${esc(asset.file_url)}" target="_blank" rel="noopener">Open saved file ↗</a></div>
    <button data-asset-delete="${esc(asset.id)}">REMOVE</button>
  </div>`).join("") : '<div class="empty">No assets saved yet. Add a link to an image, video, audio file or document.</div>';
}

async function refresh() {
  try {
    await api("/status");
    const [characterData, assetData] = await Promise.all([api("/characters"), api("/assets")]);
    characters = characterData.characters;
    assets = assetData.assets;
    $("dbStatus").textContent = "● DATABASE CONNECTED · PERSISTENT";
    $("dbStatus").classList.add("ready");
    $("storageMode").textContent = "POSTGRESQL";
    renderCharacters();
    renderAssets();
  } catch (error) {
    $("dbStatus").textContent = "● STORAGE NOT READY";
    $("storageMode").textContent = "NOT CONNECTED";
    $("characterCount").textContent = "—";
    $("assetCount").textContent = "—";
    $("characterGrid").innerHTML = `<div class="empty">Persistent library storage is not available.<br><br>${esc(error.message)}</div>`;
    note(error.message);
  }
}

function switchTab(tab) {
  activeTab = tab;
  $("charactersPanel").hidden = tab !== "characters";
  $("assetsPanel").hidden = tab !== "assets";
  document.querySelectorAll(".tab").forEach(button => button.classList.toggle("active", button.dataset.tab === tab));
  $("addButton").textContent = tab === "characters" ? "+ NEW CHARACTER" : "+ ADD ASSET";
  $("addButton").style.display = tab === "characters" ? "" : "none";
  renderCharacters();
  renderAssets();
}

function setArtworkPreview(character) {
  const preview = $("artworkPreview");
  const url = characterArtworkUrl(character);
  preview.innerHTML = url
    ? `<img src="${esc(url)}${url.startsWith("/api/") ? `?v=${Date.now()}` : ""}" alt="${esc(character.name || "Character")} generated artwork">`
    : "<span>Artwork not created yet. Generate an image to see it here.</span>";
}

function openCharacter(character) {
  const form = $("characterForm");
  form.reset();
  form.elements.id.value = character?.id || "";
  $("dialogTitle").textContent = character ? "Edit character" : "Create character";
  ["name", "role", "description", "appearance", "personality", "voice", "image_url"].forEach(key => {
    form.elements[key].value = character?.[key] || "";
  });
  form.elements.tags.value = (character?.tags || []).join(", ");
  $("artworkStyle").value = "Roblox-inspired 3D cinematic";
  $("artworkStatus").textContent = "";
  $("generateArtworkButton").disabled = false;
  $("generateArtworkButton").textContent = character?.artwork_url ? "REGENERATE ARTWORK" : "GENERATE ARTWORK";
  setArtworkPreview(character || {});
  $("characterDialog").showModal();
}

function readCharacterForm() {
  const form = $("characterForm");
  const values = Object.fromEntries(new FormData(form).entries());
  const id = values.id;
  delete values.id;
  delete values.artwork_style;
  values.tags = String(values.tags || "").split(",").map(tag => tag.trim()).filter(Boolean);
  return { id, values };
}

async function saveCharacterBeforeArtwork() {
  const { id, values } = readCharacterForm();
  if (!values.name.trim()) {
    $("characterForm").elements.name.focus();
    throw new Error("Add a character name before generating artwork.");
  }
  const response = await api(id ? "/characters/" + encodeURIComponent(id) : "/characters", {
    method: id ? "PUT" : "POST",
    body: JSON.stringify(values)
  });
  const saved = response.character;
  $("characterForm").elements.id.value = saved.id;
  const index = characters.findIndex(character => character.id === saved.id);
  if (index >= 0) characters[index] = saved;
  else characters.unshift(saved);
  return saved;
}

async function generateArtwork() {
  const button = $("generateArtworkButton");
  const status = $("artworkStatus");
  button.disabled = true;
  button.textContent = "PREPARING…";
  status.classList.remove("ok");
  status.textContent = "Saving character details…";

  try {
    const saved = await saveCharacterBeforeArtwork();
    button.textContent = "GENERATING…";
    status.textContent = "Generating artwork. This can take a little while; keep this window open.";
    const result = await api("/characters/" + encodeURIComponent(saved.id) + "/artwork", {
      method: "POST",
      body: JSON.stringify({ style: $("artworkStyle").value })
    });
    const updated = result.character;
    const index = characters.findIndex(character => character.id === updated.id);
    if (index >= 0) characters[index] = updated;
    else characters.unshift(updated);
    setArtworkPreview(updated);
    button.textContent = "REGENERATE ARTWORK";
    status.classList.add("ok");
    status.textContent = "Artwork generated and saved as this character’s portrait.";
    renderCharacters();
  } catch (error) {
    status.textContent = error.message;
    button.textContent = "TRY AGAIN";
  } finally {
    button.disabled = false;
  }
}

$("addButton").onclick = () => openCharacter(null);
$("closeDialog").onclick = $("cancelDialog").onclick = () => $("characterDialog").close();
$("generateArtworkButton").onclick = generateArtwork;

$("characterForm").onsubmit = async event => {
  event.preventDefault();
  const { id, values } = readCharacterForm();
  try {
    const result = await api(id ? "/characters/" + encodeURIComponent(id) : "/characters", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(values)
    });
    $("characterDialog").close();
    note("Character saved.");
    await refresh();
  } catch (error) {
    note(error.message);
  }
};

$("characterGrid").onclick = async event => {
  const edit = event.target.closest("[data-edit]");
  const remove = event.target.closest("[data-delete]");
  if (edit) {
    const character = characters.find(item => item.id === edit.dataset.edit);
    if (character) openCharacter(character);
  }
  if (remove && confirm("Delete this character profile? Linked asset records will remain.")) {
    try {
      await api("/characters/" + encodeURIComponent(remove.dataset.delete), { method: "DELETE" });
      await refresh();
    } catch (error) { note(error.message); }
  }
};

$("assetForm").onsubmit = async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget).entries());
  try {
    await api("/assets", { method: "POST", body: JSON.stringify(values) });
    event.currentTarget.reset();
    note("Asset record saved.");
    await refresh();
  } catch (error) { note(error.message); }
};

$("assetList").onclick = async event => {
  const button = event.target.closest("[data-asset-delete]");
  if (button && confirm("Remove this saved asset record?")) {
    try {
      await api("/assets/" + encodeURIComponent(button.dataset.assetDelete), { method: "DELETE" });
      await refresh();
    } catch (error) { note(error.message); }
  }
};

document.querySelectorAll(".tab").forEach(button => button.onclick = () => switchTab(button.dataset.tab));
$("search").oninput = () => activeTab === "characters" ? renderCharacters() : renderAssets();
refresh();
