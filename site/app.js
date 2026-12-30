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
    const errored = video.closest('.tour-card, .hero-screen')?.querySelector('.media-error:not([hidden])');
    frame?.classList.toggle('is-paused', paused && video.readyState > 0 && !errored);
  };

  const showError = (video) => {
    // A full-page capture or fast scroll can transiently abort a media request.
    // Retry once before replacing the controls with the error banner.
    clearTimeout(showError.timer?.get(video));
    const timer = setTimeout(() => {
      if (video.dataset.loading === '1') return;
      if (video.readyState >= 2 && video.videoWidth > 0) return;
      if (!video.dataset.retried) {
        video.dataset.retried = '1';
        resetSource(video);
        loadVideo(video);
        play(video);
        return;
      }
      failed.add(video);
      const container = video.closest('.tour-card, .hero-screen');
      if (container) {
        container.querySelector('.media-error')?.removeAttribute('hidden');
        container.querySelector('.tour-controls, .screen-bar [data-toggle]')?.setAttribute('hidden', '');
      }
      paintToggle(video);
      syncAllButton();
    }, 900);
    if (!showError.timer) showError.timer = new Map();
    showError.timer.set(video, timer);
  };

  const clearError = (video) => {
    clearTimeout(showError.timer?.get(video));
    delete video.dataset.retried;
    failed.delete(video);
    const container = video.closest('.tour-card, .hero-screen');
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
  const enqueueLoad = (video) => {
    loadQueue = loadQueue.then(() => {
      if (video.readyState > 0) return;
      video.dataset.loading = '1';
      loadVideo(video);
      return new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timeout);
          delete video.dataset.loading;
          resolve();
        };
        const timeout = setTimeout(finish, 4000);
        video.addEventListener('loadeddata', finish, { once: true });
        video.addEventListener('error', finish, { once: true });
      });
    });
    return loadQueue;
  };
  const loader = new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const video = entry.target;
      enqueueLoad(video).then(() => play(video));
      observer.unobserve(video);
    }
  }, { rootMargin: '240px 0px' });
  for (const video of tourVideos) loader.observe(video);

  // Pause offscreen clips that already loaded, to conserve decode work.
  const visibility = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const video = entry.target;
      if (!entry.isIntersecting && video.readyState > 0) pause(video);
      else if (entry.isIntersecting) play(video);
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
      // guard so the confirmed error state can appear.
      delete video.dataset.loading;
      showError(video);
    };
    video.addEventListener('error', markError);
    for (const source of video.querySelectorAll('source')) source.addEventListener('error', markError);
    paintToggle(video);
  }

  for (const button of document.querySelectorAll('[data-toggle]')) {
    button.addEventListener('click', () => {
      const video = document.getElementById(button.dataset.toggle)
        ?? document.querySelector(`[data-tour-video="${button.dataset.toggle}"]`);
      if (!video) return;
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
  const showDialog = (index) => {
    if (!dialog || !dialogVideo) return;
    dialogIndex = (index + tourOrder.length) % tourOrder.length;
    const video = document.querySelector(`[data-tour-video="${tourOrder[dialogIndex]}"]`);
    if (!video) return;
    const source = video.querySelector('source');
    const url = source?.getAttribute('src') ?? source?.dataset.src;
    if (!url) return;
    dialogTitle.textContent = video.closest('.tour-card')?.querySelector('h3')?.textContent ?? 'Studio 演示';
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
    button.addEventListener('click', () => showDialog(tourOrder.indexOf(button.dataset.expand)));
  }
  document.getElementById('hero-expand')?.addEventListener('click', () => showDialog(0));
  document.getElementById('dialog-prev')?.addEventListener('click', () => showDialog(dialogIndex - 1));
  document.getElementById('dialog-next')?.addEventListener('click', () => showDialog(dialogIndex + 1));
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
  if (heroVideo && videoNeedsStart(heroVideo)) play(heroVideo);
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
})();
