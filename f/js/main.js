// SPDX-License-Identifier: CC-BY-NC-SA-4.0
// Project: 2027 跨年烟火大会 (flight-to-2027)
// Author: 吮指原味小p (cccwinp) — https://v.douyin.com/0xs1NcfouF0/
// Repo: https://github.com/cccwinp/flight-to-2027
// Non-commercial use only. Keep author attribution & LICENSE notice intact.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { PhotorealPyroEngine } from './pyroEngine.js';
import { NightSkyHorizon } from './skyHorizon.js';
import { FPVDroneDirector, LOOP_DURATION } from './fpvFlight.js';
import { loadPrivate } from './private.js';
import { CinemaPhotoMontage } from './photoMontage.js';
import { MusicBeatEngine } from './audio.js';
import { HandGestureController } from './gestures.js';

const SUBTITLES_DEFAULT = [
  { t: 0.0, cn: '跨年的烟火', en: "New Year's fireworks" },
  { t: 4.2, cn: '绽放天空', en: 'Blooming in the sky' },
  { t: 8.0, cn: '我想起我们 最快乐时的笑容', en: 'I think of us, the smile of the happiest moment' },
  { t: 15.7, cn: '我曾经走过多遥远的路', en: 'What a long way to go' },
  { t: 19.5, cn: '跨越过多少海洋去看你', en: 'How many oceans have I crossed to see you?' },
  { t: 22.3, cn: '孤单的黑夜途中', en: 'On the way to the lonely night' },
  { t: 25.2, cn: '2027 · 只要想着你 我就不会惶恐', en: "2027 · Just think of you, I won't panic" },
];
let SUBTITLES = SUBTITLES_DEFAULT;

class FPVFireworksApp {
  constructor() {
    this.stage = document.getElementById('stage');
    this.isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && window.innerWidth < 1024);
    this.elapsed = 0;
    this.spaceHeld = false;
    this.shiftHeld = false;
    this.lastSubIdx = -1;
    this.particleScale = 1.0;
    this._wandRay = new THREE.Raycaster();
    this._wandNdc = new THREE.Vector2();
    this._wandPos = new THREE.Vector3();
    this._wandVel = new THREE.Vector3();
    this._wandSpPos = new THREE.Vector3();
    this._wandInward = new THREE.Vector3();
    this._wandPrev = null;
    this._wasPointing = false;
    this._avgFrameMs = 16.7;
    this._reflectInterval = this.isMobile ? 3 : 2;
    this._perfTier = 1; // 1 = FULL CINEMA | 2 = Balanced (auto on <34fps) | 3 = Smooth Rescue (auto on <22fps / software GPU)
    this._lowFpsSec = 0;
    this._highFpsSec = 0;

    this._initRenderer();
    this._initScene();
    this._initUI();
    this._initInputs();
    this._exposeDebug();
    this._initCard();

    this._entered = false;
    this._warmFrames = 0;
    this.director.seedOpeningVolley();

    this._clock = new THREE.Clock();
    this._animate();
  }

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      antialias: false, // EffectComposer renders offscreen; disabling default MSAA saves VRAM & boosts FPS!
      powerPreference: 'high-performance',
    });
    const maxDpr = this._computeSafeDpr();
    this._curDpr = maxDpr;
    this.renderer.setPixelRatio(maxDpr);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.stage.appendChild(this.renderer.domElement);

    // Detect pure software WebGL renderers (SwiftShader/llvmpipe) & integrated GPUs (Intel Iris Xe / UHD / Vega)
    this._gpuName = 'unknown';
    this._isIntegratedGpu = this.isMobile;
    try {
      const gl = this.renderer.getContext();
      const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) this._gpuName = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || 'unknown');
      if (/intel|uhd|iris|hd graphics|vega|swiftshader|llvmpipe|mesa/i.test(this._gpuName)) {
        this._isIntegratedGpu = true;
      }
      if (/swiftshader|llvmpipe|software/i.test(this._gpuName)) {
        this._perfTier = 3;
        document.body.classList.add('perf-tier-3');
      }
    } catch {}
    this._curDpr = this._computeSafeDpr();
    this.renderer.setPixelRatio(this._curDpr);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x010207);

    this.camera = new THREE.PerspectiveCamera(80, window.innerWidth / window.innerHeight, 0.4, 3400);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    // Keep crisp full-DPR scene buffer; run soft Gaussian bloom consistently at CSS viewport resolution
    // (fixes 2.25× oversized initial bloom pass on 1.5x HiDPI Chrome — identical silky glow, ZERO blocky mips!)
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(window.innerWidth, window.innerHeight),
      0.38,
      0.72,
      0.60
    );
    // Wide silky knee (`0.32`) removes hard luminosity cutoff flicker.
    if (this.bloomPass.highPassUniforms && this.bloomPass.highPassUniforms.smoothWidth) {
      this.bloomPass.highPassUniforms.smoothWidth.value = 0.32;
    }
    // Fix Three.js UnrealBloomPass's truncated box-like blur kernel: default sigma = kernelRadius
    // leaves 0.80 weight at the kernel edge (±2 half-res texels = visible 10-14px square halos on
    // isolated fading embers!). Replace with true tapering Gaussian weights (< 0.045 at edge ->
    // < 0.2% corner energy) so every bloom halo is perfectly circular & silky at all brightness levels.
    const bloomKernelRadii = [3, 5, 7, 9, 11];
    this.bloomPass.separableBlurMaterials.forEach((mat, idx) => {
      const k = bloomKernelRadii[idx] || 5;
      const sigma = Math.max(0.85, (k - 0.5) * 0.36);
      const coeffs = [];
      for (let i = 0; i < k; i++) {
        const g = Math.exp((-0.5 * i * i) / (sigma * sigma));
        const taper = Math.cos((i / k) * Math.PI * 0.5);
        coeffs.push(g * taper);
      }
      mat.uniforms.gaussianCoefficients.value = coeffs;
    });
    this.composer.addPass(this.bloomPass);
    this.bloomPass.setSize(window.innerWidth, window.innerHeight);
    this.composer.addPass(new OutputPass());
  }

  // Universal pixel-budget DPR cap: keeps 720p/1080p razor sharp while protecting 2K/4K/HiDPI Chrome & iGPUs
  // from rendering 4M–8M pixels per frame!
  // Full-quality default DPR (`1.5` desktop / `1.25` mobile); only eases down silently when a real device drops FPS!
  _computeSafeDpr() {
    const native = window.devicePixelRatio || 1;
    const hardCap = this.isMobile ? 1.25 : 1.5;
    if (this._perfTier === 3) return Math.min(native, this.isMobile ? 0.85 : 0.90);
    if (this._perfTier === 2) return Math.min(native, this.isMobile ? 1.0 : 1.1);
    return Math.min(native, hardCap);
  }

  _applyPerfTier(tier) {
    if (this._perfTier === tier) return;
    this._perfTier = tier;
    document.body.classList.toggle('perf-tier-2', tier === 2);
    document.body.classList.toggle('perf-tier-3', tier === 3);
    if (this.renderer && this.composer && this.bloomPass) {
      this._curDpr = this._computeSafeDpr();
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.renderer.setPixelRatio(this._curDpr);
      this.renderer.setSize(w, h);
      this.composer.setSize(w, h);
      this.bloomPass.setSize(w, h);
    }
    if (this.horizon) {
      this.horizon.uniforms.uPixelRatio.value = this._curDpr;
    }
    if (this.pyro && this.pyro.sparkMat) {
      this.pyro.sparkMat.uniforms.uPixelRatio.value = this._curDpr;
      if (this.pyro.wandMat) this.pyro.wandMat.uniforms.uPixelRatio.value = this._curDpr;
    }
  }

  _initScene() {
    this.music = new MusicBeatEngine('./assets/bgm.mp3');
    this.horizon = new NightSkyHorizon(this.scene, this.isMobile, this.renderer, !this._isIntegratedGpu);

    this.pyro = new PhotorealPyroEngine(
      this.scene,
      (pos, scale, type) => {
        if (!this.montage || !this.montage.active) {
          const dx = pos.x - this.camera.position.x;
          const pan = THREE.MathUtils.clamp(dx / 85, -0.85, 0.85);
          this.music.playFireworkBoom(scale, pan, type);
        }
        const dist = pos.distanceTo(this.camera.position);
        if (!this.montage || !this.montage.active) {
          if (dist < 145 || type === 'shakuCrackle') {
            const proximity = type === 'shakuCrackle' ? 1.0 : 1 - dist / 145;
            this.director.addShake(proximity * (type === 'flyThroughCrown' || type === 'shakuCrackle' ? 0.78 : 0.42));
          }
        }
      },
      (pos, col, intensity) => this.horizon.setFlash(pos, col, intensity),
      (pos, isHero) => {
        if (!this.montage || !this.montage.active) {
          const dx = pos.x - this.camera.position.x;
          const pan = THREE.MathUtils.clamp(dx / 85, -0.85, 0.85);
          this.music.playRocketLaunch(pan, isHero);
        }
      },
      this.isMobile
    );

    this.montage = new CinemaPhotoMontage();

    this.director = new FPVDroneDirector(this.camera, this.pyro, (strength) => {
      if (this.el && this.el.beatPulse) {
        this.el.beatPulse.style.opacity = String(Math.min(0.36, 0.20 * strength));
        clearTimeout(this._beatFlashTimer);
        this._beatFlashTimer = setTimeout(() => {
          this.el.beatPulse.style.opacity = '0';
        }, 120);
      }
    });
    this.director.jumpTo(0);

    this.gestures = new HandGestureController({
      videoEl: document.getElementById('gesture-video'),
      canvasEl: document.getElementById('gesture-canvas'),
      preferCpuWorker: () => this._isIntegratedGpu,
      onStatus: (msg) => this._showStatus(msg),
      onGestureEvent: (type, coords) => {
        this._tryStartMusic(true);
        if (type === 'pinch') {
          this.director.fireRapidBurst(coords.x, coords.y);
          this._showStatus('捏合连射 · Pinch Burst');
        } else if (type === 'fistRelease') {
          this.director.fireWaterfrontWave();
          this._showStatus('跨海齐射 · Waterfront Salvo');
        }
      },
    });
  }

  _initUI() {
    this.el = {
      subCn: document.getElementById('sub-cn'),
      subEn: document.getElementById('sub-en'),
      beatPulse: document.getElementById('beat-pulse'),
      musicPrompt: document.getElementById('music-prompt'),
      btnMode: document.getElementById('btn-mode'),
      btnSalvo: document.getElementById('btn-salvo'),
      btn2027: document.getElementById('btn-2027'),
      btnPhotosMenu: document.getElementById('btn-photos-menu'),
      photoPopover: document.getElementById('photo-popover'),
      btnPhotosToggle: document.getElementById('btn-photos-toggle'),
      lblPhotosToggleCn: document.getElementById('lbl-photos-toggle-cn'),
      lblPhotosToggleEn: document.getElementById('lbl-photos-toggle-en'),
      btnPhotos: document.getElementById('btn-photos'),
      inpPhotos: document.getElementById('inp-photos'),
      btnGesture: document.getElementById('btn-gesture'),
      btnMute: document.getElementById('btn-mute'),
      btnPure: document.getElementById('btn-pure'),
      btnPipPure: document.getElementById('btn-pip-pure'),
      btnRestore: document.getElementById('hud-restore'),
      gesturePip: document.getElementById('gesture-pip'),
      gestureBadge: document.getElementById('gesture-badge'),
      statusToast: document.getElementById('status-toast'),
    };

    this.el.musicPrompt.addEventListener('click', (e) => {
      e.stopPropagation();
      this._tryStartMusic(true);
    });

    this.el.btnMode.addEventListener('click', () => {
      const next = this.director.mode === 'auto' ? 'free' : 'auto';
      this.director.setMode(next);
      this.el.btnMode.classList.toggle('active', next === 'free');
      this.el.btnMode.textContent = next === 'free' ? '自由飞' : '巡航';
      this._showStatus(next === 'free' ? '自由飞 · Free Fly' : '巡航模式 · Cruise');
    });

    this.el.btnSalvo.addEventListener('click', () => {
      this._tryStartMusic(true);
      this.director.fireWaterfrontWave();
      this._showStatus('跨海齐射 · Waterfront Salvo');
    });

    this.el.btn2027.addEventListener('click', () => {
      this._tryStartMusic(true);
      this.director.launch2027Climax(0.86, true);
      this._showStatus('2027 绽放 · Finale');
    });

    const setPhotoMenuOpen = (open) => {
      if (!this.el.photoPopover || !this.el.btnPhotosMenu) return;
      this.el.photoPopover.classList.toggle('open', open);
      this.el.btnPhotosMenu.setAttribute('aria-expanded', open ? 'true' : 'false');
    };

    const syncPhotosToggleUI = (on) => {
      if (this.el.btnPhotosMenu) {
        this.el.btnPhotosMenu.classList.toggle('active', on);
        this.el.btnPhotosMenu.classList.toggle('is-off', !on);
      }
      if (this.el.lblPhotosToggleCn) this.el.lblPhotosToggleCn.textContent = on ? '关闭' : '开启';
      if (this.el.lblPhotosToggleEn) this.el.lblPhotosToggleEn.textContent = on ? 'Hide Photos' : 'Show Photos';
    };

    if (this.el.btnPhotosMenu) {
      this.el.btnPhotosMenu.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = this.el.photoPopover && this.el.photoPopover.classList.contains('open');
        setPhotoMenuOpen(!isOpen);
      });
    }

    if (this.el.photoPopover) {
      this.el.photoPopover.addEventListener('click', (e) => e.stopPropagation());
    }

    document.addEventListener('pointerdown', (e) => {
      if (this.el.photoPopover && this.el.photoPopover.classList.contains('open')) {
        if (!e.target.closest('.dock-menu-wrap')) setPhotoMenuOpen(false);
      }
    });

    if (this.el.btnPhotosToggle) {
      this.el.btnPhotosToggle.addEventListener('click', () => {
        const next = !this.montage.enabled;
        this.montage.setEnabled(next);
        syncPhotosToggleUI(next);
        setPhotoMenuOpen(false);
        this._showStatus(next ? '已开启照片 · Photos On' : '已关闭照片 · Photos Off');
      });
    }

    this.el.btnPhotos.addEventListener('click', () => {
      setPhotoMenuOpen(false);
      this.el.inpPhotos.click();
    });
    this.el.inpPhotos.addEventListener('change', async (e) => {
      const files = e.target.files;
      if (files && files.length > 0) {
        await this.montage.replaceAllPhotos(files);
        if (!this.montage.enabled) {
          this.montage.setEnabled(true);
          syncPhotosToggleUI(true);
        }
        const n = Math.min(24, files.length);
        this._showStatus(`已替换 ${n} 张照片 · ${n} Photos Loaded`);
      }
      e.target.value = '';
    });

    this.el.btnGesture.addEventListener('click', async () => {
      this._tryStartMusic(true);
      const ok = await this.gestures.toggle();
      this.el.btnGesture.classList.toggle('active', ok);
      this.el.gesturePip.classList.toggle('active', ok);
      document.body.classList.toggle('gesture-active', ok);
      if (!ok) {
        document.body.classList.remove('pure-pip-on');
        if (this.el.btnPipPure) this.el.btnPipPure.classList.remove('active');
      }
    });

    this.el.btnMute.addEventListener('click', async () => {
      if (!this.music.isPlaying) {
        await this._tryStartMusic(true);
        return;
      }
      this.music.setMuted(!this.music.muted);
      this._syncMuteUI();
    });

    const togglePure = () => document.body.classList.toggle('pure-mode');
    this.el.btnPure.addEventListener('click', togglePure);
    this.el.btnRestore.addEventListener('click', togglePure);

    if (this.el.btnPipPure) {
      this.el.btnPipPure.addEventListener('click', () => {
        if (!document.body.classList.contains('gesture-active')) return;
        const on = document.body.classList.toggle('pure-pip-on');
        this.el.btnPipPure.classList.toggle('active', on);
      });
    }
  }

  async _tryStartMusic(fromUserGesture = false) {
    if (this.music.isPlaying && !this.music.audioEl.paused) {
      this.el.musicPrompt.classList.add('hidden');
      this._syncMuteUI();
      return true;
    }
    const ok = await this.music.play();
    if (ok) {
      if (fromUserGesture && this.music.audioEl.currentTime < 0.35) {
        this.director.jumpTo(0);
        this.montage.reset();
      }
      this.el.musicPrompt.classList.add('hidden');
      this._syncMuteUI();
      if (fromUserGesture) this._showStatus('已开启音乐 · Sound On');
      return true;
    } else {
      this.el.musicPrompt.classList.remove('hidden');
      this._syncMuteUI();
      return false;
    }
  }

  _syncMuteUI() {
    const on = this.music.isPlaying && !this.music.muted;
    this.el.btnMute.textContent = on ? '音乐' : '静音';
    this.el.btnMute.classList.toggle('active', on);
  }

  _showStatus(msg) {
    this.el.statusToast.textContent = msg;
    this.el.statusToast.classList.add('show');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.el.statusToast.classList.remove('show');
    }, 2800);
  }

  _initInputs() {
    const dom = this.renderer.domElement;
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    let dragMoved = 0;

    window.addEventListener('pointermove', (e) => {
      if (dragging) {
        const dx = (e.clientX - lastX) / window.innerWidth;
        const dy = (e.clientY - lastY) / window.innerHeight;
        dragMoved += Math.hypot(e.clientX - lastX, e.clientY - lastY);
        lastX = e.clientX;
        lastY = e.clientY;
        this.director.addLookAroundDelta(dx, dy);
        return;
      }
      if (this.gestures.active && this.gestures.state.detected) return;
      const nx = (e.clientX / window.innerWidth) * 2 - 1;
      const ny = -((e.clientY / window.innerHeight) * 2 - 1);
      this.director.setSteer(nx * 0.78, ny * 0.62);
    });

    dom.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      dragMoved = 0;
      this._tryStartMusic(true);
    });

    window.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      // Clean click launches a rising waterline firework to the cursor; dragging looks around / glances back!
      if (dragMoved < 8) {
        const nx = (e.clientX / window.innerWidth) * 2 - 1;
        const ny = -((e.clientY / window.innerHeight) * 2 - 1);
        this.director.fireAhead(nx, ny, false);
      }
    });

    dom.addEventListener('dblclick', () => {
      this.director.resetLookAround();
    });

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space') {
        e.preventDefault();
        this._tryStartMusic(true);
        this.spaceHeld = true;
      } else if (e.key === 'Shift') {
        this.shiftHeld = true;
      } else if (['w', 'a', 's', 'd', 'W', 'A', 'S', 'D'].includes(e.key)) {
        this.director.setKey(e.key, true);
      } else if (e.key === 'v' || e.key === 'V') {
        this.el.btnMode.click();
      } else if (e.key === '2') {
        this.el.btn2027.click();
      } else if (e.key === 'h' || e.key === 'H') {
        document.body.classList.toggle('pure-mode');
      } else if (e.key === 'p' || e.key === 'P') {
        if (document.body.classList.contains('pure-mode') && this.el.btnPipPure) {
          this.el.btnPipPure.click();
        }
      } else if (e.key === 'm' || e.key === 'M') {
        this.el.btnMute.click();
      } else if (e.key === 'g' || e.key === 'G') {
        this.el.btnGesture.click();
      } else if (e.key === 'f' || e.key === 'F') {
        this.el.btnSalvo.click();
      } else if (e.key === 'o' || e.key === 'O') {
        if (this.el.btnPhotosToggle) this.el.btnPhotosToggle.click();
      } else if (e.key === 'Escape') {
        if (this.el.photoPopover) this.el.photoPopover.classList.remove('open');
        if (this.el.btnPhotosMenu) this.el.btnPhotosMenu.setAttribute('aria-expanded', 'false');
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') this.spaceHeld = false;
      if (e.key === 'Shift') this.shiftHeld = false;
      if (['w', 'a', 's', 'd', 'W', 'A', 'S', 'D'].includes(e.key)) {
        this.director.setKey(e.key, false);
      }
    });

    window.addEventListener('resize', () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      this._curDpr = this._computeSafeDpr();
      this.renderer.setPixelRatio(this._curDpr);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h);
      this.composer.setSize(w, h);
      this.bloomPass.setSize(w, h);
      this.pyro.onResize(this._curDpr);
      this.horizon.onResize(this._curDpr);
    });
  }

  _exposeDebug() {
    window.__FPV_PYRO__ = {
      salvo: () => this.el.btnSalvo.click(),
      fire2027: () => this.el.btn2027.click(),
      toggleFree: () => this.el.btnMode.click(),
      jump: (t) => {
        this.music.seek(t);
        this.director.jumpTo(t);
        this.montage.reset();
        this._forceReflect = true;
      },
      focalInfo: () => this.montage.focalInfo,
      stats: () => ({
        gpu: this._gpuName,
        tier: this._perfTier,
        fps: Math.round(1000 / Math.max(1, this._avgFrameMs)),
        avgFrameMs: Math.round(this._avgFrameMs * 10) / 10,
        dpr: Math.round(this._curDpr * 100) / 100,
        renderW: this.renderer.domElement.width,
        renderH: this.renderer.domElement.height,
        sparks: this.pyro.activeSparks,
        rays: this.pyro.activeRays,
        reflectInterval: this._reflectInterval,
        gestureMode: this.gestures.detector ? this.gestures.detector.mode : 'off',
        gestureDelegate: this.gestures.detector ? this.gestures.detector.delegate : 'off',
      }),
      playMusic: () => this._tryStartMusic(true),
    };
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    // Ceci 定制：倒计时门还没开时只预热 90 帧（编译着色器、解码图片），之后空转省电
    if (!this._entered && this._warmFrames++ > 90) { this._clock.getDelta(); return; }
    const realDelta = this._clock.getDelta();
    const rawDt = Math.min(0.05, realDelta);
    const rocketDt = Math.min(0.25, realDelta);
    this.elapsed += rawDt;

    // Universal Auto-FPS Quality Governor (keeps Chrome, Edge, Safari, iGPUs, 2K/4K & phones buttery smooth!):
    // Silent 3-Tier Auto-FPS Governor (zero user settings! Full MAX cinema beauty on fast GPUs,
    // automatically rescues integrated GPUs / 2.5K-4K Chrome / older phones without cutting a single firework!)
    if (!document.hidden && realDelta > 0.002 && realDelta < 0.15) {
      this._avgFrameMs = this._avgFrameMs * 0.92 + (realDelta * 1000) * 0.08;
      if (this._avgFrameMs > 29) {
        this._lowFpsSec += realDelta;
        this._highFpsSec = 0;
        if (this._perfTier === 1 && this._lowFpsSec > 1.8) {
          this._applyPerfTier(2);
          this._lowFpsSec = 0;
        } else if (this._perfTier === 2 && this._avgFrameMs > 44 && this._lowFpsSec > 2.0) {
          this._applyPerfTier(3);
          this._lowFpsSec = 0;
        }
      } else if (this._avgFrameMs < 19) {
        this._highFpsSec += realDelta;
        this._lowFpsSec = 0;
        if (this._perfTier > 1 && this._highFpsSec > 4.0) {
          this._applyPerfTier(this._perfTier - 1);
          this._highFpsSec = 0;
        }
      } else {
        this._lowFpsSec = Math.max(0, this._lowFpsSec - realDelta * 0.5);
      }
    }
    // Keep reflection camera tightly locked to FPV rolls (ZERO 4-5 frame stale double-edge ghosting!).
    // dGPU updates every frame (`1`); iGPU / mobile caps at `2` frames max (never 4-5 during flight!).
    if (this.isMobile) {
      this._reflectInterval = this._perfTier === 3 ? 3 : 2;
    } else if (!this._isIntegratedGpu && this._perfTier === 1) {
      this._reflectInterval = 1;
    } else {
      this._reflectInterval = 2;
    }

    this.music.update(rawDt);

    let userParticleSlowMo = this.spaceHeld;
    let turbo = this.shiftHeld;

    if (this.gestures.active && this.gestures.state.detected) {
      const gs = this.gestures.state;

      if (gs.gesture === 'point') {
        // ☝️ Single Index Finger -> directly steer FPV camera gaze azimuth & pitch toward fingertip!
        this._wasPointing = true;
        this.director.setGestureLookTarget(gs.tipX, gs.tipY);
        this.director.setSteer(gs.tipX * 0.85, gs.tipY * 0.65);
      } else {
        if (this._wasPointing) {
          this._wasPointing = false;
          this.director.resetLookAround();
        }
        this.director.setSteer(gs.x * 0.92, gs.y * 0.74);
      }

      if (gs.gesture === 'fist' && this.director.mode === 'free') turbo = true;

      if (!this.montage.active) {
        const aimX = gs.gesture === 'point' || gs.gesture === 'pinch' ? gs.tipX : gs.x;
        const aimY = gs.gesture === 'point' || gs.gesture === 'pinch' ? gs.tipY : gs.y;
        this._wandNdc.set(aimX * 0.85, aimY * 0.78);
        this._wandRay.setFromCamera(this._wandNdc, this.camera);
        this._wandPos.copy(this._wandRay.ray.origin).addScaledVector(this._wandRay.ray.direction, 42);
        if (this._wandPrev) {
          this._wandVel.copy(this._wandPos).sub(this._wandPrev).multiplyScalar(Math.min(12, 0.35 / Math.max(0.008, rawDt)));
        } else {
          this._wandVel.set(0, 0, 0);
          this._wandPrev = new THREE.Vector3();
        }
        this._wandPrev.copy(this._wandPos);

        if (gs.gesture === 'fist') {
          for (let k = 0; k < 8; k++) {
            const ang = this.elapsed * 9 + k * (Math.PI / 4);
            const rad = 3.5 + (1 - gs.charge) * 7.5;
            this._wandSpPos.set(
              this._wandPos.x + Math.cos(ang) * rad,
              this._wandPos.y + Math.sin(ang) * rad,
              this._wandPos.z + (Math.random() - 0.5) * 3
            );
            this._wandInward.copy(this._wandPos).sub(this._wandSpPos).multiplyScalar(3.6);
            this.pyro.spawnWandSpark(this._wandSpPos, this._wandInward, gs.charge > 0.6 ? 0x62f6ff : 0xffdf94, 3.6 + gs.charge * 1.8);
          }
        } else {
          const wandCol = gs.gesture === 'point' ? 0xffe9a6 : gs.gesture === 'pinch' ? 0xff9ec8 : 0xffcf70;
          for (let k = 0; k < 6; k++) {
            this.pyro.spawnWandSpark(this._wandPos, this._wandVel, wandCol, gs.gesture === 'point' ? 3.4 : 3.6);
          }
        }
      }

      const labels = {
        idle: '等待识别手掌',
        point: '食指 · 指哪看哪',
        steer: this.director.mode === 'free' ? '自由飞行 · 星尘' : '星尘指挥 · 微调',
        fist: gs.charge >= 0.58 ? '蓄力满 · 松手齐射' : '握拳蓄力中...',
        pinch: '捏合 · 炫彩连射',
      };
      this.el.gestureBadge.textContent = labels[gs.gesture] || '手势追踪中';
    } else {
      if (this._wasPointing) {
        this._wasPointing = false;
        this.director.resetLookAround();
      }
      this._wandPrev = null;
    }

    const isFree = this.director.mode === 'free';
    const audioTime = !isFree ? this.music.getCurrentTime() : null;
    this.director.update(this.elapsed, rawDt, 1.0, turbo, userParticleSlowMo, audioTime, false);
    // Ceci 定制：第一遍 30 秒放完（loopTime 回卷）→ 出贺卡
    if (!this._cardShown && this._entered && this.elapsed > 3 && this.director.prevLoopTime > LOOP_DURATION - 2.5 && this.director.loopTime < 2.5) this._openCard(true);

    const isParticleSlowMo = this.director.inVocalSlowMo || userParticleSlowMo;
    document.body.classList.toggle('slowmo-glow', isParticleSlowMo && !this.montage.active);
    this.particleScale = THREE.MathUtils.lerp(this.particleScale, isParticleSlowMo ? 0.22 : 1.0, Math.min(1, rawDt * 7.5));
    this.pyro.bokehBoost = isParticleSlowMo ? 1.0 : 0.0;

    this.montage.update(this.director.loopTime, isFree);
    this.pyro.update(this.elapsed, rawDt * this.particleScale, rocketDt);
    this.horizon.update(this.elapsed, rawDt, this.camera.position);

    const musicKick = Math.max(this.music.beatPulse, this.director.beatFlash);
    if (this.music.beatPulse > 0.35 && !this.montage.active && !this.director.inVocalSlowMo) {
      this.director.addShake(this.music.beatPulse * 0.16);
    }
    // Calm, razor-sharp non-glaring bloom during Acts 1-4 flight (`~0.34-0.48`, threshold `0.62`),
    // then smoothly swells into lush, radiant molten-gold bloom across the entire `25.0s-30.0s` `2027` + waterfall finale!
    const tLoop = this.director.loopTime;
    const isFinaleBloom = tLoop >= 25.0;
    // Ease glow smoothly down during late 28.5s-30.0s fadeout so dying golden embers stay silky round!
    const lateFade = tLoop > 28.5 ? Math.max(0, 1 - (tLoop - 28.5) / 1.45) : 1.0;
    const climaxBoost =
      tLoop >= 27.0 && tLoop <= 29.8
        ? 0.14 + 0.14 * lateFade
        : isFinaleBloom
          ? 0.18
          : 0.0;
    const slowMoWarmth = isParticleSlowMo ? 0.06 : 0.0;
    const targetBloom = (isFinaleBloom ? 0.42 : 0.34) + climaxBoost + slowMoWarmth + this.music.bassEnergy * 0.06 + musicKick * 0.08;
    // Never drop threshold below 0.58 (prevents UnrealBloomPass finite-kernel square halos on pinpoint sparks!)
    const targetThreshold = isFinaleBloom ? 0.58 : 0.64;
    this.bloomPass.strength = THREE.MathUtils.lerp(this.bloomPass.strength, targetBloom, Math.min(1, rawDt * 10));
    this.bloomPass.threshold = THREE.MathUtils.lerp(this.bloomPass.threshold, targetThreshold, Math.min(1, rawDt * 8));
    // Smoothly ramp firework shader glow ONLY during the 25.0s-30.0s finale (easing gently on late fadeout)
    const targetGlowMul = isFinaleBloom ? 1.08 + 0.34 * lateFade : 1.0;
    if (this.pyro.ribbonMat && this.pyro.ribbonMat.uniforms.uGlowMul) {
      const gCur = this.pyro.ribbonMat.uniforms.uGlowMul.value;
      const gNext = THREE.MathUtils.lerp(gCur, targetGlowMul, Math.min(1, rawDt * 6));
      this.pyro.ribbonMat.uniforms.uGlowMul.value = gNext;
      this.pyro.sparkMat.uniforms.uGlowMul.value = gNext;
    }

    const tStr = this.director.loopTime.toFixed(1).padStart(4, '0');
    if (this.el.telemetry) {
      this.el.telemetry.textContent = isFree ? `${tStr}s · 自由飞` : `${tStr}s`;
    }

    let sIdx = 0;
    for (let i = SUBTITLES.length - 1; i >= 0; i--) {
      if (this.director.loopTime >= SUBTITLES[i].t) {
        sIdx = i;
        break;
      }
    }
    if (sIdx !== this.lastSubIdx) {
      this.lastSubIdx = sIdx;
      this.el.subCn.textContent = SUBTITLES[sIdx].cn;
      this.el.subEn.textContent = SUBTITLES[sIdx].en;
    }

    // Adaptive Planar Mirror Reflection pass (Tier 3 skips redraw behind photos to keep beat-cuts locked on-time!)
    if (!(this._perfTier === 3 && this.montage.active)) {
      const reflStep = this.montage.active ? this._reflectInterval * 2 : this._reflectInterval;
      this.horizon.renderReflection(this.renderer, this.camera, !!this._forceReflect, [this.pyro.smokeGroup], reflStep);
      this._forceReflect = false;
    }
    this.composer.render();
  }
}

// ============================================================================
// Ceci 定制：终场手写贺卡 + 回信（私密内容来自 p.bin，由 URL 里的密钥解开）
// ============================================================================
FPVFireworksApp.prototype._initCard = function () {
  const P = window.__PRIV || {};
  const $ = (id) => document.getElementById(id);
  window.__APP = this;
  this._cardShown = false;
  this._cardReady = false;
  this._sent = false;
  const openZoom = (src) => { $('zimg').src = src; $('zoom').classList.add('on'); $('zoom').scrollTo(0, 0); };
  for (const id of ['imgFull', 'imgL', 'imgR']) $(id).addEventListener('click', (e) => openZoom(e.target.src));
  $('zx').addEventListener('click', () => $('zoom').classList.remove('on'));
  $('txtBtn').addEventListener('click', () => {
    const b = $('cardBody'); b.classList.toggle('on');
    $('txtBtn').textContent = b.classList.contains('on') ? '收起文字' : '文字版';
    if (b.classList.contains('on')) b.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('back').addEventListener('click', () => { $('card').classList.remove('on'); this._cardMusic(false); });
  $('btn-card').addEventListener('click', () => this._openCard(false));
  $('send').addEventListener('click', async () => {
    const t = $('reply').value.trim();
    if (!t) { $('sendSt').textContent = '先写点什么呀'; return; }
    $('send').disabled = true; $('sendSt').textContent = '发送中…';
    const text = `【${P.her || 'Ceci'} 的新年回信】\n${t}\n\n—— ${new Date().toLocaleString('zh-CN', { timeZone: 'America/Los_Angeles' })}（洛杉矶）`;
    const jobs = []; const ctl = new AbortController(); setTimeout(() => ctl.abort(), 9000);
    try { if (P.form) { const fd = new FormData(); fd.append(P.field, text); jobs.push(fetch(P.form, { method: 'POST', mode: 'no-cors', body: fd, signal: ctl.signal })); } } catch (_) {}
    if (P.hook) jobs.push(fetch(P.hook, { method: 'POST', mode: 'no-cors', signal: ctl.signal, headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ subject: '💌 ' + (P.her || 'Ceci') + ' 的新年回信', text }) }));
    try { await Promise.allSettled(jobs); } catch (_) {}
    this._sent = true; $('send').disabled = false; $('sendSt').textContent = '发出去了 💌 我会第一时间看到'; $('reply').value = '';
    try { this.el.btnSalvo.click(); } catch (_) {}
  });
  // 阻止卡片内的操作触发舞台的点击/拖动
  for (const id of ['card', 'zoom']) for (const ev of ['pointerdown', 'pointerup', 'pointermove', 'click', 'dblclick', 'touchstart', 'touchmove', 'wheel']) $(id).addEventListener(ev, (e) => e.stopPropagation());
  $('card').addEventListener('keydown', (e) => e.stopPropagation());
  if (P.hook) { try { const left = window.__GATE_TARGET - Date.now(); fetch(P.hook, { method: 'POST', mode: 'no-cors', keepalive: true, headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ subject: '👀 她打开了跨年倒计时页', text: `${new Date().toLocaleString('zh-CN', { timeZone: 'America/New_York' })}（纽约时间）· ${left > 0 ? '距洛杉矶跨年还有 ' + Math.round(left / 60000) + ' 分钟' : '已过零点，可直接进入'}\n${navigator.userAgent}\n${screen.width}x${screen.height}` }) }).catch(() => {}); } catch (_) {} }
};

// ============================================================================
// Ceci 定制：倒计时门（洛杉矶 2027-01-01 00:00 = UTC 08:00）；?at=ISO 时间 可改目标（测试用）
// 到点前进不去；她点过屏幕后到点自动开始（点击让浏览器允许自动放音乐），没点过就出「开始」按钮
// ============================================================================
function setupGate(app) {
  const $ = (id) => document.getElementById(id);
  const q = new URLSearchParams(location.search);
  let TARGET = Date.UTC(2027, 0, 1, 8, 0, 0);
  if (q.get('at')) { const t = Date.parse(q.get('at')); if (!isNaN(t)) TARGET = t; }
  window.__GATE_TARGET = TARGET;
  let armed = false, done = false;
  const pad = (v) => String(v).padStart(2, '0');
  const fmt = (ms) => { const s = Math.floor(ms / 1000); const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (d ? d + ' 天 ' : '') + pad(h) + ':' + pad(m) + ':' + pad(x); };
  const laNow = () => new Date().toLocaleTimeString('zh-CN', { timeZone: 'America/Los_Angeles', hour12: false });
  const go = () => { if (done) return; done = true; app._enter(); };
  const arm = () => {
    if (armed || done) return; armed = true; $('gate').classList.add('armed'); $('gateHint').textContent = '✓ 准备好了 · 到点自动开始';
    // 借这次点击把音频“解锁”（iOS 需要在手势里 play 过一次）：静音放一下立刻停
    try { const el = app.music.audioEl; app.music._ensureContext(); el.muted = true; el.play().then(() => { el.pause(); el.currentTime = 0; el.muted = false; }).catch(() => { el.muted = false; }); } catch (_) {}
  };
  $('gate').addEventListener('pointerdown', () => { if (TARGET - Date.now() <= 0) go(); else arm(); });
  $('gateGo').addEventListener('click', (e) => { e.stopPropagation(); go(); });
  const tick = () => {
    if (done) return;
    const left = TARGET - Date.now();
    if (left <= 0) {
      $('gateNum').textContent = '2027';
      $('gate').classList.add('zero');
      $('gateSub').textContent = '洛杉矶 · 新年快乐';
      if (armed) { setTimeout(go, 900); }
      else { $('gateHint').textContent = ''; $('gateGo').classList.add('on'); }
      return;
    }
    if (left <= 10500) { $('gate').classList.add('final'); $('gateNum').textContent = String(Math.ceil(left / 1000)); $('gateSub').textContent = ''; }
    else { $('gateNum').textContent = fmt(left); $('gateSub').textContent = '距离洛杉矶 2027 · 现在 ' + laNow(); }
    setTimeout(tick, left <= 10500 ? 100 : 250);
  };
  tick();
}
FPVFireworksApp.prototype._enter = async function () {
  if (this._entered) return;
  this._entered = true;
  document.getElementById('gate').classList.add('off');
  setTimeout(() => { const g = document.getElementById('gate'); if (g) g.remove(); }, 1600);
  this.elapsed = 0;
  this.lastSubIdx = -1;
  this.director.jumpTo(0);
  this.montage.reset();
  this.director.seedOpeningVolley();
  this._forceReflect = true;
  const ok = await this._tryStartMusic(true);
  if (ok) { this.music.seek(0); this.director.jumpTo(0); this.montage.reset(); }
  const P = window.__PRIV || {};
  if (P.hook) { try { fetch(P.hook, { method: 'POST', mode: 'no-cors', keepalive: true, headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ subject: '🎆 她进入了跨年烟火', text: `${new Date().toLocaleString('zh-CN', { timeZone: 'America/New_York' })}（纽约时间）· 音乐${ok ? '已自动播放' : '没放出来'}\n${navigator.userAgent}` }) }).catch(() => {}); } catch (_) {} }
};

FPVFireworksApp.prototype._openCard = function (auto) {
  const P = window.__PRIV || {};
  const $ = (id) => document.getElementById(id);
  if (!P.files) { if (!auto) this._showStatus('链接不完整 · 贺卡打不开'); return; }
  if (!this._cardReady) {
    this._cardReady = true;
    $('imgFull').src = P.files.card; $('imgL').src = P.files.card_L || P.files.card; $('imgR').src = P.files.card_R || P.files.card;
    $('cardBody').textContent = P.cardText || '';
  }
  this._cardShown = true;
  $('btn-card').classList.remove('hidden');
  $('card').classList.add('on');
  this._cardMusic(true);
  if (auto) this._showStatus('烟火还在放 · 看完贺卡点「回到烟花」');
};

// 贺卡环节：BGM 淡出停掉，换成轻音乐（p.bin 里的 song，走同一个 AudioContext，iOS 上不需要再点一次）；回到烟花时反过来，并从头重放
FPVFireworksApp.prototype._cardMusic = async function (on) {
  const P = window.__PRIV || {};
  const m = this.music;
  const c = m.ctx;
  if (on) {
    if (this._softOn) return;
    this._softOn = true;
    if (m.setSfxOff) m.setSfxOff(true);
    if (m.musicGain && c) { m.musicGain.gain.cancelScheduledValues(c.currentTime); m.musicGain.gain.setTargetAtTime(0, c.currentTime, 0.6); }
    clearTimeout(this._bgmPauseT);
    this._bgmPauseT = setTimeout(() => { try { if (this._softOn) m.audioEl.pause(); } catch (_) {} }, 2400);
    if (!P.files || !P.files.song || !c) return;
    try {
      if (!this._softBuf) this._softBuf = await c.decodeAudioData(await (await fetch(P.files.song)).arrayBuffer());
      if (!this._softOn) return;
      const g = c.createGain(); g.gain.setValueAtTime(0, c.currentTime); g.gain.linearRampToValueAtTime(0.42, c.currentTime + 2.5);
      const src = c.createBufferSource(); src.buffer = this._softBuf; src.loop = false; src.connect(g); g.connect(c.destination); src.start(c.currentTime + 1.2);
      src.onended = () => { if (this._soft && this._soft.src === src) this._soft = null; };
      this._soft = { src, g };
    } catch (e) { console.warn('soft music failed', e); }
  } else {
    if (!this._softOn) return;
    this._softOn = false;
    clearTimeout(this._bgmPauseT);
    if (m.setSfxOff) m.setSfxOff(false);
    if (this._soft && c) { const { src, g } = this._soft; this._soft = null; g.gain.cancelScheduledValues(c.currentTime); g.gain.setTargetAtTime(0, c.currentTime, 0.4); setTimeout(() => { try { src.stop(); } catch (_) {} }, 1800); }
    if (m.musicGain && c) { m.musicGain.gain.cancelScheduledValues(c.currentTime); m.musicGain.gain.setTargetAtTime(m.muted ? 0 : 0.94, c.currentTime + 0.8, 0.5); }
    if (m.audioEl.paused) {
      try { m.seek(0); await m.audioEl.play(); m.isPlaying = true; this.director.jumpTo(0); this.montage.reset(); this._forceReflect = true; } catch (_) { m.isPlaying = false; this.el.musicPrompt.classList.remove('hidden'); }
    }
  }
};

window.addEventListener('DOMContentLoaded', async () => {
  const priv = await loadPrivate();
  if (priv) { window.__PRIV = priv; if (Array.isArray(priv.subs) && priv.subs.length) SUBTITLES = priv.subs; document.title = priv.title || document.title; }
  const app = new FPVFireworksApp();
  setupGate(app);
});
