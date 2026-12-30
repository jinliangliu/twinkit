/**
 * Landing-page media and navigation controller.
 *
 * Posters load eagerly so every clip has a visible frame even before scrolling
 * (and during full-page capture). Video bytes stay deferred via `data-src` and
 * are attached only when the clip approaches the viewport, which works in every
 * browser regardless of native `<video loading="lazy">` support. Respects
 * prefers-reduced-motion while still allowing an explicit user play click.
 */
(() => {
  const videos = [...document.querySelectorAll('video:not(#dialog-video)')];
  const tourVideos = videos.filter((video) => video.hasAttribute('data-lazy'));
  const heroVideo = document.getElementById('hero-video');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  // Native autoplay ignores prefers-reduced-motion; strip the attribute so
  // only an explicit click can start playback in that mode.
  if (reducedMotion.matches) {
    for (const video of videos) video.removeAttribute('autoplay');
  }
  const userPaused = new Set();
  const failed = new Set();

  const idOf = (video) => video.id || video.dataset.tourVideo;
  const toggleButton = (video) => document.querySelector(`[data-toggle="${idOf(video)}"]`);

  const paintToggle = (video) => {
    const button = toggleButton(video);
    if (!button) return;
    const paused = video.paused;
    button.setAttribute('aria-pressed', String(paused));
    button.setAttribute('aria-label', paused ? '播放该段演示' : '暂停该段演示');
    const icon = button.querySelector('.icon-pause, .icon-play');
    if (icon) icon.className = paused ? 'icon-play' : 'icon-pause';
    const text = button.querySelector('.toggle-text');
    if (text) text.textContent = paused ? '播放' : '暂停';
    const frame = video.closest('.screen-frame, .tour-media');
    const errored = video.closest('.tour-card, .hero-screen, .mario-recording')?.querySelector('.media-error:not([hidden])');
    frame?.classList.toggle('is-paused', paused && video.readyState > 0 && !errored);
  };

  const errorTimers = new Map();
  const clearErrorTimers = (video) => {
    for (const timer of errorTimers.get(video) ?? []) clearTimeout(timer);
    errorTimers.delete(video);
  };
  const addErrorTimer = (video, timer) => {
    const list = errorTimers.get(video) ?? [];
    list.push(timer);
    errorTimers.set(video, list);
  };
  const finalizeError = (video) => {
    if (video.readyState >= 2 && video.videoWidth > 0) return;
    failed.add(video);
    const container = video.closest('.tour-card, .hero-screen, .mario-recording');
    if (container) {
      container.querySelector('.media-error')?.removeAttribute('hidden');
      container.querySelector('.tour-controls, .screen-bar [data-toggle]')?.setAttribute('hidden', '');
    }
    paintToggle(video);
    syncAllButton();
  };
  const showError = (video) => {
    // A full-page capture or fast scroll can transiently abort a media request.
    // Retry once before replacing the controls with the error banner.
    clearErrorTimers(video);
    addErrorTimer(video, setTimeout(() => {
      if (video.dataset.loading === '1') return;
      if (video.readyState >= 2 && video.videoWidth > 0) return;
      if (!video.dataset.retried) {
        video.dataset.retried = '1';
        resetSource(video);
        loadVideo(video);
        play(video);
        // An offscreen clip may never emit a second error event.
        addErrorTimer(video, setTimeout(() => {
          if (video.dataset.loading !== '1') finalizeError(video);
        }, 1600));
        return;
      }
      finalizeError(video);
    }, 900));
  };

  const clearError = (video) => {
    clearErrorTimers(video);
    delete video.dataset.retried;
    failed.delete(video);
    const container = video.closest('.tour-card, .hero-screen, .mario-recording');
    if (container) {
      container.querySelector('.media-error')?.setAttribute('hidden', '');
      container.querySelector('.tour-controls, .screen-bar [data-toggle]')?.removeAttribute('hidden');
    }
    paintToggle(video);
  };

  function resetSource(video) {
    for (const source of video.querySelectorAll('source')) {
      if (source.dataset.src) continue;
      const original = source.getAttribute('src');
      if (original) source.dataset.src = original;
      source.removeAttribute('src');
    }
  }

  const loadVideo = (video) => {
    const source = video.querySelector('source[data-src]');
    if (source) {
      source.src = source.dataset.src;
      delete source.dataset.src;
      video.load();
    }
    return video.readyState > 0 || source !== null;
  };

  const play = (video, userInitiated = false) => {
    if (reducedMotion.matches && !userInitiated) return;
    if (userPaused.has(video) && !userInitiated) return;
    if (failed.has(video)) return;
    const attempt = video.play();
    if (attempt?.catch) attempt.catch(() => paintToggle(video));
    paintToggle(video);
  };

  const pause = (video) => {
    video.pause();
    paintToggle(video);
  };

  const syncAllButton = () => {
    const button = document.getElementById('toggle-all-videos');
    if (button) {
      const active = videos.filter((video) => video.readyState > 0 && !failed.has(video));
      const allPlaying = active.length > 0 && active.every((video) => !video.paused);
      button.textContent = allPlaying ? '暂停全部' : '播放全部';
      button.setAttribute('aria-pressed', String(allPlaying));
    }
    const retryButton = document.getElementById('retry-all-videos');
    if (retryButton) retryButton.hidden = failed.size === 0;
  };

  // Posters are visible immediately; media bytes attach when near the viewport.
  // One load at a time avoids decoder contention when a full-page capture or a
  // fast scroll brings several clips into view simultaneously.
  let loadQueue = Promise.resolve();
  const pendingLoad = new Map();
  const enqueueLoad = (video) => {
    loadQueue = loadQueue.then(() => {
      if (video.readyState > 0) return;
      video.dataset.loading = '1';
      loadVideo(video);
      return new Promise((resolve) => {
        const finish = (timedOut = false) => {
          clearTimeout(timeout);
          pendingLoad.delete(video);
          delete video.dataset.loading;
          resolve();
          // An offscreen clip may never emit a media error; surface the
          // fallback once its load slot has expired with no data.
          if (timedOut && video.readyState === 0 && !failed.has(video)) showError(video);
        };
        pendingLoad.set(video, () => finish(false));
        const timeout = setTimeout(() => finish(true), 2500);
        video.addEventListener('loadeddata', () => finish(false), { once: true });
        video.addEventListener('error', () => finish(false), { once: true });
      });
    });
    return loadQueue;
  };
  const loader = new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const video = entry.target;
      enqueueLoad(video).then(() => {
        if (videoNeedsStart(video)) play(video);
        else if (!video.paused) pause(video);
      });
      observer.unobserve(video);
    }
  }, { rootMargin: '240px 0px' });
  for (const video of tourVideos) loader.observe(video);

  // Pause offscreen clips that already loaded, to conserve decode work.
  const visibility = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const video = entry.target;
      if (!entry.isIntersecting && video.readyState > 0) pause(video);
      else if (entry.isIntersecting && videoNeedsStart(video)) play(video);
    }
  }, { threshold: 0.25 });
  for (const video of tourVideos) visibility.observe(video);

  for (const video of videos) {
    video.addEventListener('play', syncAllButton);
    video.addEventListener('pause', syncAllButton);
    video.addEventListener('loadeddata', () => {
      if (video.readyState >= 2 && video.videoWidth > 0) clearError(video);
    });
    const progress = document.querySelector(`[data-progress="${idOf(video)}"]`);
    const timeLabel = document.querySelector(`[data-time="${idOf(video)}"]`);
    const formatTime = (value) => `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
    const updateProgress = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      if (progress) progress.style.setProperty('--progress', duration ? `${(video.currentTime / duration) * 100}%` : '0%');
      if (timeLabel) timeLabel.textContent = `${formatTime(video.currentTime)} / ${formatTime(duration)}`;
    };
    video.addEventListener('timeupdate', updateProgress);
    video.addEventListener('loadedmetadata', updateProgress);
    const markError = () => {
      // A source-level failure may not bubble a video error; release the queue
      // guard so the confirmed error state can appear without waiting for the
      // load timeout.
      pendingLoad.get(video)?.();
      delete video.dataset.loading;
      showError(video);
    };
    video.addEventListener('error', markError);
    for (const source of video.querySelectorAll('source')) source.addEventListener('error', markError);
    paintToggle(video);
  }

  for (const button of document.querySelectorAll('[data-toggle]')) {
    button.addEventListener('click', () => {
      // Prefer the explicit media key: a section anchor may share the name
      // (e.g. the #mario section vs. the Mario clip).
      const video = document.querySelector(`[data-tour-video="${button.dataset.toggle}"]`)
        ?? document.getElementById(button.dataset.toggle);
      if (!(video instanceof HTMLVideoElement)) return;
      if (video.paused) {
        userPaused.delete(video);
        loadVideo(video);
        play(video, true);
      } else {
        userPaused.add(video);
        pause(video);
      }
      syncAllButton();
    });
  }

  for (const button of document.querySelectorAll('[data-replay]')) {
    button.addEventListener('click', () => {
      const video = document.querySelector(`[data-tour-video="${button.dataset.replay}"]`);
      if (!video) return;
      userPaused.delete(video);
      clearError(video);
      loadVideo(video);
      video.currentTime = 0;
      play(video, true);
    });
  }

  for (const button of document.querySelectorAll('[data-retry]')) {
    button.addEventListener('click', () => {
      const video = document.querySelector(`[data-tour-video="${button.dataset.retry}"]`);
      if (!video) return;
      clearError(video);
      resetSource(video);
      loadVideo(video);
      play(video, true);
      syncAllButton();
    });
  }

  document.getElementById('hero-retry')?.addEventListener('click', () => {
    if (!heroVideo) return;
    clearError(heroVideo);
    userPaused.delete(heroVideo);
    resetSource(heroVideo);
    loadVideo(heroVideo);
    play(heroVideo, true);
    syncAllButton();
  });

  // Enlarged playback for reading the Studio UI details.
  const tourOrder = ['assemble', 'explode', 'inspect', 'publish'];
  const dialog = document.getElementById('video-dialog');
  const dialogVideo = document.getElementById('dialog-video');
  const dialogTitle = document.getElementById('dialog-title');
  const dialogError = document.getElementById('dialog-error');
  let dialogIndex = 0;
  const showDialog = (target) => {
    if (!dialog || !dialogVideo) return;
    const key = typeof target === 'number' ? tourOrder[target] : target;
    const video = document.querySelector(`[data-tour-video="${key}"]`);
    if (!video) return;
    dialogIndex = Math.max(0, tourOrder.indexOf(key));
    const source = video.querySelector('source');
    const url = source?.getAttribute('src') ?? source?.dataset.src;
    if (!url) return;
    dialogTitle.textContent = video.closest('.tour-card, .mario-recording')?.querySelector('h3')?.textContent ?? 'Studio 演示';
    dialogError?.setAttribute('hidden', '');
    dialogVideo.poster = video.poster;
    dialogVideo.src = url;
    if (!dialog.open) dialog.showModal();
    play(dialogVideo, true);
  };
  dialogVideo?.addEventListener('loadeddata', () => dialogError?.setAttribute('hidden', ''));
  dialogVideo?.addEventListener('error', () => {
    dialogVideo.pause();
    dialogError?.removeAttribute('hidden');
  });
  document.getElementById('dialog-retry')?.addEventListener('click', () => {
    if (!dialogVideo) return;
    dialogError?.setAttribute('hidden', '');
    dialogVideo.load();
    play(dialogVideo, true);
  });
  for (const button of document.querySelectorAll('[data-expand]')) {
    button.addEventListener('click', () => showDialog(button.dataset.expand));
  }
  document.getElementById('hero-expand')?.addEventListener('click', () => showDialog(0));
  document.getElementById('dialog-prev')?.addEventListener('click', () => showDialog(tourOrder[(dialogIndex - 1 + tourOrder.length) % tourOrder.length]));
  document.getElementById('dialog-next')?.addEventListener('click', () => showDialog(tourOrder[(dialogIndex + 1) % tourOrder.length]));
  document.getElementById('dialog-close')?.addEventListener('click', () => dialog?.close());
  dialog?.addEventListener('close', () => {
    dialogVideo?.pause();
    dialogError?.setAttribute('hidden', '');
    if (dialogVideo) dialogVideo.removeAttribute('src');
    dialogVideo?.load();
  });

  const allButton = document.getElementById('toggle-all-videos');
  allButton?.addEventListener('click', () => {
    const active = videos.filter((video) => video.readyState > 0 && !failed.has(video));
    const shouldPlay = !(active.length > 0 && active.every((video) => !video.paused));
    for (const video of videos) {
      if (shouldPlay) {
        userPaused.delete(video);
        loadVideo(video);
        play(video, true);
      } else {
        userPaused.add(video);
        pause(video);
      }
    }
    syncAllButton();
  });

  document.getElementById('retry-all-videos')?.addEventListener('click', () => {
    for (const video of [...failed]) {
      clearError(video);
      userPaused.delete(video);
      resetSource(video);
      loadVideo(video);
      play(video, true);
    }
    syncAllButton();
  });

  const applyReducedMotion = () => {
    for (const video of videos) {
      if (video === dialogVideo) continue;
      if (reducedMotion.matches) pause(video);
      else { loadVideo(video); play(video); }
    }
    syncAllButton();
  };
  reducedMotion.addEventListener('change', applyReducedMotion);
  if (heroVideo) {
    if (videoNeedsStart(heroVideo)) play(heroVideo);
    else pause(heroVideo);
  }
  syncAllButton();

  function videoNeedsStart(video) {
    return !reducedMotion.matches && !userPaused.has(video);
  }

  // Mobile navigation toggle.
  const menuButton = document.getElementById('menu-toggle');
  const mobileNav = document.getElementById('mobile-nav');
  const navBackdrop = document.getElementById('nav-backdrop');
  const closeMenu = () => {
    if (!menuButton || !mobileNav) return;
    mobileNav.hidden = true;
    if (navBackdrop) navBackdrop.hidden = true;
    menuButton.setAttribute('aria-expanded', 'false');
    menuButton.setAttribute('aria-label', '打开导航菜单');
  };
  menuButton?.addEventListener('click', () => {
    if (!mobileNav) return;
    const open = mobileNav.hidden;
    mobileNav.hidden = !open;
    if (navBackdrop) navBackdrop.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
    menuButton.setAttribute('aria-label', open ? '关闭导航菜单' : '打开导航菜单');
  });
  navBackdrop?.addEventListener('click', closeMenu);
  mobileNav?.addEventListener('click', (event) => {
    if (event.target.closest('a')) closeMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeMenu();
  });

  // Copy the quick-start commands.
  const copyButton = document.getElementById('copy-commands');
  const toast = document.getElementById('toast');
  const showToast = (message) => {
    if (!toast) return;
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => { toast.hidden = true; }, 2200);
  };
  copyButton?.addEventListener('click', async () => {
    const text = document.getElementById('commands')?.innerText ?? '';
    try {
      await navigator.clipboard.writeText(text);
      showToast('命令已复制到剪贴板');
    } catch {
      showToast('剪贴板不可用，请手动选择复制');
    }
  });

  // Mario design-time assistant: an interactive, deterministic dialogue demo.
  // Every line mirrors the real `answer()` / `respond()` output in
  // apps/studio/src/ui/mario.ts for the 95-node skid workspace.
  const marioChat = document.getElementById('mario-chat');
  const marioTyping = document.getElementById('mario-typing');
  const marioPause = document.getElementById('mario-pause');
  const marioReplay = document.getElementById('mario-replay');
  const marioScenes = [...document.querySelectorAll('[data-mario-scene]')];
  if (marioChat) {
    const sceneOrder = ['preflight', 'library', 'boundary'];
    const scenes = {
      preflight: {
        prompt: 'Check assembly',
        notes: [
          { tone: 'ok', text: 'Ready — 95 nodes, 4 assets. No blocking issues.' },
          { tone: 'info', text: '2 documents in this workspace.' },
        ],
      },
      library: {
        prompt: 'go to assets',
        notes: [{ tone: 'info', text: 'The library has 4 assets.' }],
        system: '已跳转到 Assets 面板 · 4 个真实 CAD 资产',
      },
      boundary: {
        prompt: 'what can you do?',
        notes: [{
          tone: 'info',
          text: 'Mario works locally in this design-time workspace. I can check the assembly, report documents and assets, undo an edit, or take you to a panel.',
          detail: 'Try: "check assembly", "go to parts", "undo last edit". I never contact equipment or change the published contract.',
        }],
      },
    };
    let sceneIndex = 0;
    let paused = reducedMotion.matches;
    let allowMotion = false;
    let marioVisible = false;
    let timer;
    let generation = 0;
    const immediate = () => reducedMotion.matches && !allowMotion;
    const wait = (ms, token) => new Promise((resolve) => {
      timer = setTimeout(() => resolve(token === generation), ms);
    });
    const paintPause = () => {
      if (!marioPause) return;
      marioPause.textContent = paused ? '继续' : '暂停';
      marioPause.setAttribute('aria-pressed', String(paused));
    };
    const addRow = (className, text, detail) => {
      const row = document.createElement('div');
      row.className = className;
      const label = document.createElement('p');
      label.textContent = text;
      row.append(label);
      if (detail) {
        const pre = document.createElement('pre');
        pre.textContent = detail;
        row.append(pre);
      }
      marioChat.append(row);
    };
    const paintScene = () => {
      for (const button of marioScenes) {
        button.classList.toggle('is-active', button.dataset.marioScene === sceneOrder[sceneIndex]);
      }
    };
    const run = async (instant = false) => {
      clearTimeout(timer);
      generation += 1;
      const token = generation;
      const scene = scenes[sceneOrder[sceneIndex]];
      paintScene();
      if (marioTyping) marioTyping.textContent = '';
      if (instant || immediate()) {
        marioChat.replaceChildren();
        addRow('mario-user', scene.prompt);
        for (const note of scene.notes) addRow(`mario-note is-${note.tone}`, note.text, note.detail);
        if (scene.system) addRow('mario-system', scene.system);
        if (marioTyping) marioTyping.textContent = scene.prompt;
      } else {
        // Keep the previous exchange visible while the next prompt is typed.
        for (let i = 1; i <= scene.prompt.length; i += 1) {
          while (paused) { if (!(await wait(200, token))) return; }
          if (marioTyping) marioTyping.textContent = scene.prompt.slice(0, i);
          if (!(await wait(42, token))) return;
        }
        marioChat.replaceChildren();
        addRow('mario-user', scene.prompt);
        if (marioTyping) marioTyping.textContent = '';
        if (!(await wait(280, token))) return;
        for (const note of scene.notes) {
          while (paused) { if (!(await wait(200, token))) return; }
          addRow(`mario-note is-${note.tone}`, note.text, note.detail);
          if (!(await wait(620, token))) return;
        }
        if (scene.system) addRow('mario-system', scene.system);
      }
      if (!marioVisible) return;
      while (paused) { if (!(await wait(200, token))) return; }
      if (!(await wait(2600, token))) return;
      sceneIndex = (sceneIndex + 1) % sceneOrder.length;
      run();
    };
    paintPause();
    // Populate the first exchange immediately so static captures never show an
    // empty panel, but start the cycle only once the section is on screen.
    run(true);
    const marioSection = document.getElementById('mario');
    if (marioSection && 'IntersectionObserver' in window) {
      const marioObserver = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        marioObserver.disconnect();
        marioVisible = true;
        if (!paused) run(true);
      }, { threshold: 0.2 });
      marioObserver.observe(marioSection);
    } else {
      marioVisible = true;
    }
    marioPause?.addEventListener('click', () => {
      paused = !paused;
      if (!paused && immediate()) { allowMotion = true; run(); }
      paintPause();
    });
    marioReplay?.addEventListener('click', () => {
      sceneIndex = 0;
      paused = false;
      allowMotion = true;
      paintPause();
      run();
    });
    for (const button of marioScenes) {
      button.addEventListener('click', () => {
        const index = sceneOrder.indexOf(button.dataset.marioScene);
        if (index < 0) return;
        sceneIndex = index;
        allowMotion = true;
        paused = false;
        paintPause();
        run();
      });
    }
    reducedMotion.addEventListener('change', () => {
      if (immediate()) { paused = true; run(); }
      else { paused = false; allowMotion = true; run(); }
      paintPause();
    });
  }
})();
