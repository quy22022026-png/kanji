(() => {
  const STORAGE_KEYS = {
    TEXT: "novel_reader_text_v1",
    INDEX: "novel_reader_index_v1",
    RATE: "novel_reader_rate_v1",
    VOICE: "novel_reader_voice_v1",
    BGM_VOL: "novel_reader_bgm_vol_v1",
    API_URL: "novel_reader_api_url_v1"
  };

  // File WAV im lặng 1 giây siêu nhẹ (44 bytes + silence) giữ iOS Safari chạy nền khi tắt màn hình
  const SILENT_WAV =
    "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

  const el = {
    inputPanel: document.getElementById("inputPanel"),
    settingsPanel: document.getElementById("settingsPanel"),
    toggleInputBtn: document.getElementById("toggleInputBtn"),
    toggleSettingsBtn: document.getElementById("toggleSettingsBtn"),
    storyInput: document.getElementById("storyInput"),
    loadStoryBtn: document.getElementById("loadStoryBtn"),
    clearStoryBtn: document.getElementById("clearStoryBtn"),
    voiceSelect: document.getElementById("voiceSelect"),
    rateRange: document.getElementById("rateRange"),
    rateValue: document.getElementById("rateValue"),
    bgmFileInput: document.getElementById("bgmFileInput"),
    bgmToggleBtn: document.getElementById("bgmToggleBtn"),
    bgmVolume: document.getElementById("bgmVolume"),
    bgmVolValue: document.getElementById("bgmVolValue"),
    apiUrlInput: document.getElementById("apiUrlInput"),
    readerContainer: document.getElementById("readerContainer"),
    progressText: document.getElementById("progressText"),
    prevBtn: document.getElementById("prevBtn"),
    playPauseBtn: document.getElementById("playPauseBtn"),
    nextBtn: document.getElementById("nextBtn"),
    ttsAudio: document.getElementById("ttsAudio"),
    bgmAudio: document.getElementById("bgmAudio")
  };

  let chunks = [];
  let currentIndex = 0;
  let isPlaying = false;
  let sessionId = 0; // Chống chồng tiếng khi người dùng bấm chuyển câu liên tục
  let voices = [];
  let bgmEnabled = true;
  let bgmObjectUrl = null;
  let nextPrefetch = { index: -1, blobUrl: null };

  // --- 1. Tách văn bản dài thành từng câu ngắn để đọc mượt & không tràn RAM ---
  function splitIntoChunks(rawText) {
    const cleaned = rawText.replace(/\r\n/g, "\n").trim();
    if (!cleaned) return [];

    const paragraphs = cleaned.split(/\n+/);
    const result = [];

    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) continue;

      // Tách theo dấu kết thúc câu nhưng giữ nguyên dấu câu
      const sentences = trimmed.match(/[^.!?…;]+[.!?…;]*\s*/g) || [trimmed];
      let buffer = "";

      for (const s of sentences) {
        const part = s.trim();
        if (!part) continue;

        if ((buffer + " " + part).trim().length <= 190) {
          buffer = (buffer ? buffer + " " : "") + part;
        } else {
          if (buffer) result.push(buffer);
          // Nếu 1 câu đơn lẻ quá dài (>220 ký tự), cắt tiếp theo dấu phẩy
          if (part.length > 220) {
            const subParts = part.split(/,\s*/);
            let subBuf = "";
            for (const sp of subParts) {
              if ((subBuf + ", " + sp).length <= 190) {
                subBuf = subBuf ? subBuf + ", " + sp : sp;
              } else {
                if (subBuf) result.push(subBuf);
                subBuf = sp;
              }
            }
            buffer = subBuf;
          } else {
            buffer = part;
          }
        }
      }
      if (buffer) result.push(buffer);
    }
    return result;
  }

  // --- 2. Lưu & khôi phục trạng thái đọc ---
  function saveProgress() {
    try {
      localStorage.setItem(STORAGE_KEYS.INDEX, String(currentIndex));
    } catch (_) {}
    updateProgressBadge();
  }

  function updateProgressBadge() {
    const total = chunks.length;
    const current = total > 0 ? Math.min(currentIndex + 1, total) : 0;
    el.progressText.textContent = `${current} / ${total} câu`;
  }

  function renderReader() {
    el.readerContainer.innerHTML = "";
    if (chunks.length === 0) {
      el.readerContainer.innerHTML =
        '<p class="empty-state">Bấm <strong>Dán truyện</strong> ở góc trên để thêm nội dung, hoặc tiếp tục đoạn đang nghe dở.</p>';
      updateProgressBadge();
      return;
    }

    const frag = document.createDocumentFragment();
    chunks.forEach((text, idx) => {
      const p = document.createElement("p");
      p.className = "chunk" + (idx === currentIndex ? " active" : "");
      p.dataset.index = String(idx);
      p.textContent = text;
      frag.appendChild(p);
    });
    el.readerContainer.appendChild(frag);
    updateProgressBadge();
    scrollToActiveChunk(false);
  }

  function highlightActiveChunk() {
    // Tối ưu mát máy: Không thao tác DOM khi màn hình đang tắt hoặc trình duyệt chạy nền
    if (document.hidden) return;

    const prev = el.readerContainer.querySelector(".chunk.active");
    if (prev) prev.classList.remove("active");

    const curr = el.readerContainer.querySelector(`.chunk[data-index="${currentIndex}"]`);
    if (curr) {
      curr.classList.add("active");
      scrollToActiveChunk(true);
    }
  }

  function scrollToActiveChunk(smooth = true) {
    if (document.hidden) return;
    const curr = el.readerContainer.querySelector(`.chunk[data-index="${currentIndex}"]`);
    if (curr) {
      curr.scrollIntoView({
        behavior: smooth ? "smooth" : "auto",
        block: "center"
      });
    }
  }

  // --- 3. Quản lý giọng đọc (Ưu tiên API ngoài nếu có, mặc định dùng giọng máy) ---
  function populateVoices() {
    if (!("speechSynthesis" in window)) return;
    const all = window.speechSynthesis.getVoices();
    if (!all.length) return;

    // Ưu tiên xếp giọng tiếng Việt lên đầu danh sách
    voices = [...all].sort((a, b) => {
      const aVi = a.lang.toLowerCase().includes("vi") ? 0 : 1;
      const bVi = b.lang.toLowerCase().includes("vi") ? 0 : 1;
      return aVi - bVi;
    });

    const savedVoice = localStorage.getItem(STORAGE_KEYS.VOICE);
    el.voiceSelect.innerHTML = "";

    voices.forEach((v) => {
      const opt = document.createElement("option");
      opt.value = v.name;
      opt.textContent = `${v.name} (${v.lang})`;
      if (savedVoice && v.name === savedVoice) opt.selected = true;
      el.voiceSelect.appendChild(opt);
    });

    if (!savedVoice && voices.length > 0) {
      const viVoice = voices.find((v) => v.lang.toLowerCase().includes("vi"));
      if (viVoice) el.voiceSelect.value = viVoice.name;
    }
  }

  function clearPrefetch() {
    if (nextPrefetch.blobUrl) {
      URL.revokeObjectURL(nextPrefetch.blobUrl);
    }
    nextPrefetch = { index: -1, blobUrl: null };
  }

  async function fetchApiAudioBlob(text, rate, apiBaseUrl) {
    const url = new URL(apiBaseUrl);
    url.searchParams.set("text", text);
    url.searchParams.set("rate", String(rate));
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error("TTS API error");
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  async function prefetchNextChunk(nextIdx, rate, apiBaseUrl) {
    if (!apiBaseUrl || nextIdx >= chunks.length) return;
    if (nextPrefetch.index === nextIdx && nextPrefetch.blobUrl) return;

    clearPrefetch();
    try {
      const blobUrl = await fetchApiAudioBlob(chunks[nextIdx], rate, apiBaseUrl);
      nextPrefetch = { index: nextIdx, blobUrl };
    } catch (_) {
      // Bỏ qua lỗi prefetch, sẽ thử lại hoặc fallback khi đọc tới câu đó
    }
  }

  function startKeepAliveAudio() {
    if (el.ttsAudio.src !== SILENT_WAV) {
      el.ttsAudio.src = SILENT_WAV;
    }
    el.ttsAudio.loop = true;
    el.ttsAudio.play().catch(() => {});
  }

  function startBgmIfReady() {
    if (bgmEnabled && bgmObjectUrl && el.bgmAudio.paused) {
      el.bgmAudio.play().catch(() => {});
    }
  }

  function pauseBgm() {
    if (!el.bgmAudio.paused) {
      el.bgmAudio.pause();
    }
  }

  function stopCurrentSpeech() {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    el.ttsAudio.pause();
    el.ttsAudio.onended = null;
    el.ttsAudio.onerror = null;
  }

  async function speakChunk(index, activeSession) {
    if (activeSession !== sessionId) return;
    if (index >= chunks.length) {
      pauseReading(true);
      return;
    }

    currentIndex = index;
    saveProgress();
    highlightActiveChunk();
    updateMediaSessionMetadata();

    const text = chunks[index];
    const rate = parseFloat(el.rateRange.value) || 1.0;
    const apiBaseUrl = el.apiUrlInput.value.trim();

    // Nhánh A: Dùng API giọng AI trả về MP3 nếu người dùng đã cấu hình
    if (apiBaseUrl) {
      try {
        let audioUrl = null;
        if (nextPrefetch.index === index && nextPrefetch.blobUrl) {
          audioUrl = nextPrefetch.blobUrl;
          nextPrefetch = { index: -1, blobUrl: null };
        } else {
          audioUrl = await fetchApiAudioBlob(text, rate, apiBaseUrl);
        }

        if (activeSession !== sessionId) {
          URL.revokeObjectURL(audioUrl);
          return;
        }

        // Tải trước đúng 1 câu kế tiếp
        prefetchNextChunk(index + 1, rate, apiBaseUrl);

        el.ttsAudio.loop = false;
        el.ttsAudio.src = audioUrl;
        el.ttsAudio.onended = () => {
          URL.revokeObjectURL(audioUrl);
          if (activeSession === sessionId && isPlaying) {
            speakChunk(index + 1, activeSession);
          }
        };
        el.ttsAudio.onerror = () => {
          URL.revokeObjectURL(audioUrl);
          if (activeSession === sessionId && isPlaying) {
            speakWithWebSpeech(text, rate, index, activeSession);
          }
        };
        await el.ttsAudio.play();
        return;
      } catch (_) {
        // Fallback tự động sang giọng của máy nếu mất mạng hoặc API lỗi
      }
    }

    // Nhánh B: Dùng giọng đọc có sẵn trên máy + thẻ audio im lặng giữ chạy nền iOS
    startKeepAliveAudio();
    speakWithWebSpeech(text, rate, index, activeSession);
  }

  function speakWithWebSpeech(text, rate, index, activeSession) {
    if (!("speechSynthesis" in window)) {
      alert("Trình duyệt này không hỗ trợ đọc văn bản tự động.");
      pauseReading(false);
      return;
    }

    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    const chosenVoice = voices.find((v) => v.name === el.voiceSelect.value);
    if (chosenVoice) {
      utter.voice = chosenVoice;
      utter.lang = chosenVoice.lang;
    } else {
      utter.lang = "vi-VN";
    }
    utter.rate = rate;

    utter.onend = () => {
      if (activeSession === sessionId && isPlaying) {
        speakChunk(index + 1, activeSession);
      }
    };

    utter.onerror = (e) => {
      if (e.error === "interrupted" || e.error === "canceled") return;
      if (activeSession === sessionId && isPlaying) {
        setTimeout(() => speakChunk(index + 1, activeSession), 250);
      }
    };

    window.speechSynthesis.speak(utter);
  }

  // --- 4. Điều khiển Phát / Tạm dừng / Chuyển câu ---
  function startReading() {
    if (chunks.length === 0) {
      el.inputPanel.classList.remove("hidden");
      el.storyInput.focus();
      return;
    }
    if (currentIndex >= chunks.length) {
      currentIndex = 0;
    }
    isPlaying = true;
    sessionId += 1;
    el.playPauseBtn.textContent = "⏸ Tạm dừng";
    startBgmIfReady();
    updateMediaSessionState();
    speakChunk(currentIndex, sessionId);
  }

  function pauseReading(resetToStart = false) {
    isPlaying = false;
    sessionId += 1;
    stopCurrentSpeech();
    pauseBgm();
    if (resetToStart) {
      currentIndex = 0;
      saveProgress();
      highlightActiveChunk();
    }
    el.playPauseBtn.textContent = "▶ Nghe tiếp";
    updateMediaSessionState();
  }

  function jumpToChunk(targetIndex) {
    if (chunks.length === 0) return;
    currentIndex = Math.max(0, Math.min(targetIndex, chunks.length - 1));
    saveProgress();
    highlightActiveChunk();

    if (isPlaying) {
      sessionId += 1;
      stopCurrentSpeech();
      speakChunk(currentIndex, sessionId);
    }
  }

  // --- 5. Điều khiển ngoài màn hình khóa (Media Session API) ---
  function setupMediaSession() {
    if (!("mediaSession" in navigator)) return;

    navigator.mediaSession.setActionHandler("play", () => startReading());
    navigator.mediaSession.setActionHandler("pause", () => pauseReading(false));
    navigator.mediaSession.setActionHandler("previoustrack", () => jumpToChunk(currentIndex - 1));
    navigator.mediaSession.setActionHandler("nexttrack", () => jumpToChunk(currentIndex + 1));
  }

  function updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: `Câu ${currentIndex + 1} / ${chunks.length}`,
      artist: chunks[currentIndex] ? chunks[currentIndex].slice(0, 60) : "Đọc Truyện Audio",
      album: "Trình đọc tiểu thuyết"
    });
  }

  function updateMediaSessionState() {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
  }

  // --- 6. Gắn sự kiện giao diện ---
  el.toggleInputBtn.addEventListener("click", () => {
    el.inputPanel.classList.toggle("hidden");
    el.settingsPanel.classList.add("hidden");
  });

  el.toggleSettingsBtn.addEventListener("click", () => {
    el.settingsPanel.classList.toggle("hidden");
    el.inputPanel.classList.add("hidden");
  });

  el.loadStoryBtn.addEventListener("click", () => {
    const text = el.storyInput.value.trim();
    if (!text) return;

    pauseReading(false);
    clearPrefetch();
    chunks = splitIntoChunks(text);
    currentIndex = 0;

    try {
      localStorage.setItem(STORAGE_KEYS.TEXT, text);
      localStorage.setItem(STORAGE_KEYS.INDEX, "0");
    } catch (_) {
      alert("Văn bản quá dài vượt mức lưu trữ trình duyệt, app vẫn đọc bình thường trong phiên này.");
    }

    renderReader();
    el.inputPanel.classList.add("hidden");
    startReading();
  });

  el.clearStoryBtn.addEventListener("click", () => {
    pauseReading(false);
    clearPrefetch();
    el.storyInput.value = "";
    chunks = [];
    currentIndex = 0;
    localStorage.removeItem(STORAGE_KEYS.TEXT);
    localStorage.removeItem(STORAGE_KEYS.INDEX);
    renderReader();
  });

  el.readerContainer.addEventListener("click", (e) => {
    const target = e.target.closest(".chunk");
    if (!target) return;
    const idx = parseInt(target.dataset.index, 10);
    if (!Number.isNaN(idx)) {
      currentIndex = idx;
      saveProgress();
      highlightActiveChunk();
      if (!isPlaying) {
        startReading();
      } else {
        jumpToChunk(idx);
      }
    }
  });

  el.playPauseBtn.addEventListener("click", () => {
    if (isPlaying) pauseReading(false);
    else startReading();
  });

  el.prevBtn.addEventListener("click", () => jumpToChunk(currentIndex - 1));
  el.nextBtn.addEventListener("click", () => jumpToChunk(currentIndex + 1));

  el.rateRange.addEventListener("input", () => {
    const val = parseFloat(el.rateRange.value).toFixed(2).replace(/\.00$/, ".0");
    el.rateValue.textContent = `${val}x`;
    localStorage.setItem(STORAGE_KEYS.RATE, el.rateRange.value);
    clearPrefetch();
  });

  el.voiceSelect.addEventListener("change", () => {
    localStorage.setItem(STORAGE_KEYS.VOICE, el.voiceSelect.value);
  });

  el.apiUrlInput.addEventListener("change", () => {
    localStorage.setItem(STORAGE_KEYS.API_URL, el.apiUrlInput.value.trim());
    clearPrefetch();
  });

  el.bgmFileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (bgmObjectUrl) URL.revokeObjectURL(bgmObjectUrl);
    bgmObjectUrl = URL.createObjectURL(file);
    el.bgmAudio.src = bgmObjectUrl;
    el.bgmAudio.volume = parseFloat(el.bgmVolume.value) || 0.2;
    bgmEnabled = true;
    el.bgmToggleBtn.textContent = "Tắt nhạc";
    if (isPlaying) startBgmIfReady();
  });

  el.bgmToggleBtn.addEventListener("click", () => {
    bgmEnabled = !bgmEnabled;
    el.bgmToggleBtn.textContent = bgmEnabled ? "Tắt nhạc" : "Bật nhạc";
    if (bgmEnabled && isPlaying) startBgmIfReady();
    else pauseBgm();
  });

  el.bgmVolume.addEventListener("input", () => {
    const vol = parseFloat(el.bgmVolume.value);
    el.bgmAudio.volume = vol;
    el.bgmVolValue.textContent = `${Math.round(vol * 100)}%`;
    localStorage.setItem(STORAGE_KEYS.BGM_VOL, String(vol));
  });

  // Khi mở sáng màn hình lại, đồng bộ vị trí cuộn tới đúng câu đang đọc ngầm
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && chunks.length > 0) {
      highlightActiveChunk();
    } else {
      saveProgress();
    }
  });

  window.addEventListener("pagehide", saveProgress);

  // --- 7. Khởi tạo khi mở app ---
  function init() {
    populateVoices();
    if ("speechSynthesis" in window) {
      window.speechSynthesis.onvoiceschanged = populateVoices;
    }

    const savedRate = localStorage.getItem(STORAGE_KEYS.RATE);
    if (savedRate) {
      el.rateRange.value = savedRate;
      el.rateValue.textContent = `${parseFloat(savedRate)}x`;
    }

    const savedBgmVol = localStorage.getItem(STORAGE_KEYS.BGM_VOL);
    if (savedBgmVol !== null) {
      el.bgmVolume.value = savedBgmVol;
      el.bgmAudio.volume = parseFloat(savedBgmVol);
      el.bgmVolValue.textContent = `${Math.round(parseFloat(savedBgmVol) * 100)}%`;
    } else {
      el.bgmAudio.volume = 0.2;
    }

    const savedApi = localStorage.getItem(STORAGE_KEYS.API_URL);
    if (savedApi) el.apiUrlInput.value = savedApi;

    const savedText = localStorage.getItem(STORAGE_KEYS.TEXT);
    const savedIndex = parseInt(localStorage.getItem(STORAGE_KEYS.INDEX) || "0", 10);

    if (savedText) {
      el.storyInput.value = savedText;
      chunks = splitIntoChunks(savedText);
      currentIndex = Number.isNaN(savedIndex) ? 0 : Math.min(savedIndex, Math.max(0, chunks.length - 1));
      el.inputPanel.classList.add("hidden");
    }

    renderReader();
    setupMediaSession();
  }

  init();
})();
