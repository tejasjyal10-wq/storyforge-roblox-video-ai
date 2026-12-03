'use strict';

document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("studioForm");
  const storyIdea = document.getElementById("storyIdea");
  const characterCount = document.getElementById("characterCount");
  const createStoryBtn = document.getElementById("createStoryBtn");

  const DRAFT_KEY = "storyforge_studio_settings";
  const CONFIG_KEY = "storyforge_config";

  if (!form || !storyIdea || !createStoryBtn) return;

  function getSelectedValue(name, fallback = "") {
    const selected = form.querySelector(`input[name="${name}"]:checked`);
    return selected ? selected.value : fallback;
  }

  function getChecked(name) {
    const checkbox = form.querySelector(`input[name="${name}"]`);
    return checkbox ? checkbox.checked : false;
  }

  function getGenres() {
    const mainGenre = getSelectedValue("genre", "Adventure");
    const customInput = document.getElementById("customGenres");
    const extraGenres = customInput
      ? customInput.value.split(",").map(genre => genre.trim()).filter(Boolean)
      : [];
    return [...new Set([mainGenre, ...extraGenres])];
  }

  function updateCharacterCount() {
    if (characterCount) characterCount.textContent = `${storyIdea.value.length} characters`;
  }

  function getStudioSettings() {
    return {
      genre: getSelectedValue("genre", "Adventure"),
      customGenres: document.getElementById("customGenres")?.value || "",
      characterMode: getSelectedValue("characterMode", "automatic"),
      visualStyle: document.getElementById("visualStyle")?.value || "Roblox Cinematic",
      duration: document.getElementById("duration")?.value || "8",
      quality: document.getElementById("quality")?.value || "High",
      backgroundMusic: getChecked("backgroundMusic"),
      soundEffects: getChecked("soundEffects"),
      voiceNarration: getChecked("voiceNarration"),
      characterDialogue: getChecked("characterDialogue")
    };
  }

  function saveSettings() {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(getStudioSettings()));
    } catch (error) {
      console.warn("Could not save Studio settings:", error);
    }
  }

  function restoreSettings() {
    let settings;
    try {
      settings = JSON.parse(localStorage.getItem(DRAFT_KEY));
    } catch (error) {
      console.warn("Could not restore Studio settings:", error);
      return;
    }

    // Always start with a blank story prompt.
    storyIdea.value = "";
    if (!settings) {
      updateCharacterCount();
      return;
    }

    if (settings.genre) {
      const genreRadio = form.querySelector(`input[name="genre"][value="${CSS.escape(settings.genre)}"]`);
      if (genreRadio) genreRadio.checked = true;
    }

    const customGenres = document.getElementById("customGenres");
    if (customGenres && typeof settings.customGenres === "string") customGenres.value = settings.customGenres;

    if (settings.characterMode) {
      const normalizedCharacterMode =
        settings.characterMode === "library" ? "automatic" : settings.characterMode;
      const characterRadio = form.querySelector(
        `input[name="characterMode"][value="${CSS.escape(normalizedCharacterMode)}"]`
      );
      if (characterRadio) characterRadio.checked = true;
    }

    const visualStyle = document.getElementById("visualStyle");
    if (visualStyle && settings.visualStyle) visualStyle.value = settings.visualStyle;

    const duration = document.getElementById("duration");
    if (duration) {
      const selectedDuration = Number(settings.duration);
      duration.value = [4, 8, 12].includes(selectedDuration) ? String(selectedDuration) : "8";
    }

    const quality = document.getElementById("quality");
    if (quality && settings.quality) quality.value = settings.quality;

    ["backgroundMusic", "soundEffects", "voiceNarration", "characterDialogue"].forEach(name => {
      const checkbox = form.querySelector(`input[name="${name}"]`);
      if (checkbox && typeof settings[name] === "boolean") checkbox.checked = settings[name];
    });

    updateCharacterCount();
  }

  form.addEventListener("input", () => {
    updateCharacterCount();
    saveSettings();
  });
  form.addEventListener("change", saveSettings);

  restoreSettings();
  updateCharacterCount();

  form.addEventListener("submit", event => {
    event.preventDefault();
    const idea = storyIdea.value.trim();
    if (!idea) {
      storyIdea.focus();
      alert("Please enter your story idea first.");
      return;
    }

    const selectedDuration = Number(document.getElementById("duration").value);
    const configuration = {
      id: "story_" + Date.now(),
      storyIdea: idea,
      genres: getGenres(),
      mainGenre: getSelectedValue("genre", "Adventure"),
      customGenres: document.getElementById("customGenres")?.value || "",
      characterMode: getSelectedValue("characterMode", "automatic"),
      visualStyle: document.getElementById("visualStyle").value,
      duration: [4, 8, 12].includes(selectedDuration) ? selectedDuration : 8,
      quality: document.getElementById("quality").value,
      audio: {
        backgroundMusic: getChecked("backgroundMusic"),
        soundEffects: getChecked("soundEffects"),
        voiceNarration: getChecked("voiceNarration"),
        characterDialogue: getChecked("characterDialogue")
      },
      createdAt: new Date().toISOString(),
      status: "ready"
    };

    try {
      sessionStorage.setItem(CONFIG_KEY, JSON.stringify(configuration));
    } catch (error) {
      console.error("Could not save story configuration:", error);
      alert("Unable to save your story. Please try again.");
      return;
    }

    saveSettings();
    createStoryBtn.disabled = true;
    createStoryBtn.style.opacity = "0.7";
    const buttonText = createStoryBtn.querySelector("span");
    if (buttonText) buttonText.textContent = "OPENING PRODUCTION...";
    window.location.href = "/production.html";
  });

  console.log("StoryForge Studio initialized successfully.");
});
