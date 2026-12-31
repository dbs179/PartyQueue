/** Pool Special page: one occasion at a time. Special overrides Mood. */

export function createSpecialUi({ fetchFn = fetch, onChange } = {}) {
  const chips = document.getElementById("special-chips");
  const notes = document.getElementById("special-notes");
  const sendBtn = document.getElementById("special-send");
  const stat = document.getElementById("mix-stat-special");
  const moodStat = document.getElementById("mix-stat-mood");
  const status = document.getElementById("special-status");
  let selected = null;
  let label = null;
  let requestSent = false;

  function paint() {
    if (chips) {
      for (const btn of chips.querySelectorAll("[data-special]")) {
        const on = btn.dataset.special === selected;
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      }
    }
    if (stat) stat.textContent = label || "Off";
    if (moodStat && selected) moodStat.textContent = "Overridden";
    if (status && !requestSent) {
      status.textContent = selected
        ? `${label} is on. Mood is overridden until you tap it again or pick a Mood.`
        : "Pick one occasion. Tap it again to turn Special off.";
    }
    onChange?.({ specialOccasion: selected, label });
  }

  function applyState(data) {
    selected =
      typeof data?.specialOccasion === "string" && data.specialOccasion
        ? data.specialOccasion
        : null;
    label = typeof data?.label === "string" && data.label ? data.label : null;
    paint();
  }

  async function load() {
    try {
      const res = await fetchFn("/api/occasions/special");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not load Special.");
      applyState(data);
      const flagRes = await fetchFn("/api/occasions/special/request");
      const flag = await flagRes.json().catch(() => ({}));
      if (flagRes.ok && notes && typeof flag.notes === "string" && !notes.value) {
        notes.value = flag.notes;
      }
    } catch (err) {
      if (status) status.textContent = err.message || "Could not load Special.";
    }
  }

  async function choose(id) {
    const next = selected === id ? null : id;
    requestSent = false;
    try {
      const res = await fetchFn("/api/occasions/special", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ specialOccasion: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save Special.");
      applyState(data);
    } catch (err) {
      if (status) status.textContent = err.message || "Could not save Special.";
    }
  }

  async function sendRequest() {
    if (!selected) {
      if (status) status.textContent = "Pick a special occasion first.";
      return;
    }
    try {
      const res = await fetchFn("/api/occasions/special/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          occasionId: selected,
          notes: notes?.value || "",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not send the Special request.");
      applyState(data);
      requestSent = true;
      if (status) {
        status.textContent = `${label} request sent. Cursor on the party PC can pick this up.`;
      }
    } catch (err) {
      if (status) {
        status.textContent = err.message || "Could not send the Special request.";
      }
    }
  }

  chips?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-special]");
    if (!btn) return;
    void choose(btn.dataset.special);
  });
  sendBtn?.addEventListener("click", () => {
    void sendRequest();
  });

  return {
    load,
    applyState,
    currentId: () => selected,
    currentLabel: () => label,
  };
}
