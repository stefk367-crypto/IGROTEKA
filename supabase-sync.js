/* ============================================================
   SUPABASE SYNC — синхронізація прогресу (монети, теми, рекорди)
   між пристроями через вхід Google / GitHub.
   Підключати після supabase-js (CDN) і config.js, перед або
   після engine.js — порядок з engine.js не важливий.
   ============================================================ */

(function () {
  const SUPA_URL = window.SUPABASE_URL || '';
  const SUPA_KEY = window.SUPABASE_ANON_KEY || '';

  let supa = null;
  if (window.supabase && SUPA_URL && SUPA_KEY && !SUPA_URL.includes('ВАШ-ПРОЕКТ')) {
    supa = window.supabase.createClient(SUPA_URL, SUPA_KEY);
  }

  // Ключі, які завжди синхронізуємо, + всі, що закінчуються на "_best"
  // (рекорди ігор: snake_best, flappy_best, simon_best, 2048_best, ...)
  const KNOWN_KEYS = [
    'koinzal_total_earned', 'koinzal_total_spent', 'koinzal_xp', 'koinzal_xp_boost_until', 'koinzal_theme',
    'koinzal_owned_themes', 'koinzal_frame', 'koinzal_owned_frames',
    'koinzal_daily_date', 'koinzal_daily_streak', 'koinzal_total_playtime_seconds',
    'koinzal_sessions_ever'
  ];
  function collectBestKeys() {
    const out = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.endsWith('_best')) out.push(k);
      }
    } catch (e) {}
    return out;
  }

  function snapshotLocal() {
    const keys = KNOWN_KEYS.concat(collectBestKeys());
    const obj = {};
    keys.forEach(k => {
      try { const v = localStorage.getItem(k); if (v !== null) obj[k] = v; } catch (e) {}
    });
    return obj;
  }

  // Мерджимо так, щоб ніколи не втратити прогрес: числа — максимум,
  // списки тем — об'єднання, інше — remote виграє тільки якщо local порожній.
  function applyRemote(obj) {
    if (!obj) return;
    Object.keys(obj).forEach(k => {
      const remote = obj[k];
      if (remote === null || remote === undefined) return;
      let local = null;
      try { local = localStorage.getItem(k); } catch (e) {}

      const isNumeric = k.endsWith('_best') || k === 'koinzal_total_earned' ||
        k === 'koinzal_total_spent' || k === 'koinzal_daily_streak' || k === 'koinzal_xp' ||
        k === 'koinzal_xp_boost_until' || k === 'koinzal_total_playtime_seconds' ||
        k === 'koinzal_sessions_ever';

      if (isNumeric) {
        const rv = Number(remote) || 0, lv = Number(local) || 0;
        try { localStorage.setItem(k, String(Math.max(rv, lv))); } catch (e) {}
      } else if (k === 'koinzal_owned_themes' || k === 'koinzal_owned_frames') {
        try {
          const fallback = k === 'koinzal_owned_frames' ? '["none"]' : '["default"]';
          const remoteList = JSON.parse(remote || fallback);
          const localList = JSON.parse(local || fallback);
          const merged = Array.from(new Set([...remoteList, ...localList]));
          localStorage.setItem(k, JSON.stringify(merged));
        } catch (e) {}
      } else if (local === null) {
        try { localStorage.setItem(k, remote); } catch (e) {}
      }
    });
  }

  // Прибирає з адресного рядка залишки access_token/refresh_token після
  // обробки входу — без цього повторний логін накопичує токени в URL.
  function cleanUrlHash() {
    if (window.location.hash && window.location.hash.includes('access_token')) {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      } catch (e) {}
    }
  }

  const SupaSync = {
    user: null,
    ready: false,

    // Кожен цикл "зміна користувача → _handleUserSwitch → pull → push" (і при
    // стартовому init(), і при вході/виході через onAuthStateChange) триматься
    // в цій проміс-"защіпці". resetProgress() чекає на неї ПЕРЕД тим, як сам
    // чистити localStorage/базу — інакше, якщо гравець натисне "Скинути" одразу
    // після входу на ІНШИЙ акаунт, фоновий pull() (ще не завершений) може
    // "проскочити" між нашим чищенням і відправкою — і повернути старі дані
    // назад на сервер прямо під час скидання.
    _authSyncPromise: null,

    async init() {
      if (!supa) { this.ready = true; return; }
      const { data } = await supa.auth.getSession();
      this.user = data && data.session ? data.session.user : null;
      if (this.user) {
        this._authSyncPromise = (async () => { this._handleUserSwitch(); await this.pull(); await this.push(); })();
        try { await this._authSyncPromise; } catch (e) {}
      }
      this.ready = true;
      cleanUrlHash();
      window.dispatchEvent(new CustomEvent('supa-auth-change', { detail: this.user }));

      supa.auth.onAuthStateChange(async (_event, session) => {
        this.user = session ? session.user : null;
        // Одразу після входу пушимо стан — інакше рядок у public_stats
        // (і, відповідно, у рейтингу) з'являється тільки за 30 сек
        // таймером або коли гравець піде зі сторінки.
        if (this.user) {
          this._authSyncPromise = (async () => { this._handleUserSwitch(); await this.pull(); await this.push(); })();
          try { await this._authSyncPromise; } catch (e) {}
        }
        cleanUrlHash();
        window.dispatchEvent(new CustomEvent('supa-auth-change', { detail: this.user }));
      });
    },

    // Прогрес лежить у localStorage — він спільний для БУДЬ-ЯКОГО акаунта
    // в цьому браузері. Якщо гравець заходив раніше під ІНШИМ акаунтом,
    // без цієї перевірки прогрес одного акаунта "перетікав" би в інший
    // через мердж по максимуму при наступному pull().
    KEY_LAST_USER: 'koinzal_last_user_id',
    _handleUserSwitch() {
      let lastId = null;
      try { lastId = localStorage.getItem(this.KEY_LAST_USER); } catch (e) {}
      if (lastId && lastId !== this.user.id) this._clearLocalProgress();
      try { localStorage.setItem(this.KEY_LAST_USER, this.user.id); } catch (e) {}
    },
    _clearLocalProgress() {
      const explicitKeys = [
        'snake_best', 'tetris_best', '2048_best', 'flappy_best', 'simon_best', 'pong_wins',
        'spaceshooter_best', 'minesweeper_wins', 'moles_best', 'memory_best_moves',
        'arkanoid_won', 'platformer_won', 'puzzle15_solved'
      ];
      try {
        const toRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('koinzal_') || explicitKeys.includes(k)) && k !== this.KEY_LAST_USER) {
            toRemove.push(k);
          }
        }
        toRemove.forEach(k => localStorage.removeItem(k));
      } catch (e) {}
    },

    async signInGoogle() {
      if (!supa) return alert('Supabase не налаштовано — заповни config.js');
      await supa.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.href } });
    },
    async signInGithub() {
      if (!supa) return alert('Supabase не налаштовано — заповни config.js');
      await supa.auth.signInWithOAuth({ provider: 'github', options: { redirectTo: window.location.href } });
    },
    async signOut() {
      if (!supa) return;
      await this.push(); // зберегти останній стан перед виходом
      await supa.auth.signOut();
      // Перезавантажуємо сторінку: клієнт Supabase ще донастроює внутрішнє
      // сховище після виходу, і миттєвий повторний вхід без перезавантаження
      // іноді "провалюється" з першого кліку.
      window.location.reload();
    },

    async pull() {
      if (!supa || !this.user) return;
      const { data, error } = await supa.from('profiles').select('data').eq('id', this.user.id).maybeSingle();
      if (!error && data && data.data) applyRemote(data.data);
    },
    async push() {
      if (!supa || !this.user) return;
      const snap = snapshotLocal();
      await supa.from('profiles').upsert({ id: this.user.id, data: snap, updated_at: new Date().toISOString() });
      await this.pushPublicStats();
    },

    // Викликати після будь-якої значущої локальної зміни (монети, XP,
    // покупка теми/рамки тощо) — зберігає в Supabase за ~1.5 сек, а не
    // раз на 30 сек чи при закритті вкладки. Кілька викликів поспіль
    // (наприклад під час швидкої гри) об'єднуються в один запит.
    _pushTimer: null,
    schedulePush() {
      if (!supa || !this.user) return;
      clearTimeout(this._pushTimer);
      this._pushTimer = setTimeout(() => this.push(), 1500);
    },

    // Окремий публічний "зріз" для лідерборду: нік/аватар з OAuth (не email!)
    // + рівень/XP/досягнення/рекорди. Пишеться в окрему таблицю public_stats,
    // яку читати можуть усі (див. supabase-leaderboard-schema.sql).
    async pushPublicStats() {
      if (!supa || !this.user) return;
      if (!window.Engine) { console.warn('[koinzal] pushPublicStats: Engine ще не завантажено'); return; }
      const meta = this.user.user_metadata || {};
      const name = meta.full_name || meta.name || meta.user_name || 'Гравець';
      const avatar = meta.avatar_url || meta.picture || '';
      const level = Engine.LevelManager.getLevel();
      const xp = Engine.LevelManager.getXp();
      const achievements = Engine.Achievements.unlocked().length;
      const coins_total = Engine.CoinBank.getTotalEarned();
      const playtime_seconds = (function () { try { return Number(localStorage.getItem('koinzal_total_playtime_seconds') || 0); } catch (e) { return 0; } })();
      const sessions_ever = (function () { try { return Number(localStorage.getItem('koinzal_sessions_ever') || 0); } catch (e) { return 0; } })();
      const themes_owned = Engine.ThemeManager.getOwned().length;
      const frame = Engine.FrameManager.getActive();
      const frames_owned = Engine.FrameManager.getOwned().filter(id => id !== 'none').length;
      const coins_now = Engine.CoinBank.get();
      const coins_spent = Engine.CoinBank.getTotalSpent();
      const daily_streak = Engine.DailyBonus.getStreak();
      const booster_uses = safeNum('koinzal_booster_uses');
      const exchange_count = safeNum('koinzal_xp_exchange_count');
      const games_played_ever = (function () { try { return (JSON.parse(localStorage.getItem('koinzal_games_played_ever') || '[]')).length; } catch (e) { return 0; } })();
      const recordKeys = [
        'snake_best', 'tetris_best', '2048_best', 'flappy_best', 'simon_best', 'pong_wins',
        'spaceshooter_best', 'minesweeper_wins', 'moles_best', 'memory_best_moves',
        'arkanoid_won', 'platformer_won', 'puzzle15_solved'
      ];
      const records = {};
      recordKeys.forEach(k => {
        try { const v = localStorage.getItem(k); if (v !== null) records[k] = Number(v) || 0; } catch (e) {}
      });
      try {
        const { error } = await supa.from('public_stats').upsert({
          id: this.user.id, name, avatar_url: avatar, level, xp, achievements, records,
          coins_total, playtime_seconds, sessions_ever, themes_owned, games_played_ever, frame, frames_owned,
          coins_now, coins_spent, daily_streak, booster_uses, exchange_count,
          updated_at: new Date().toISOString()
        });
        if (error) console.error('[koinzal] pushPublicStats failed:', error);
      } catch (e) { console.error('[koinzal] pushPublicStats threw:', e); }
    },

    // Надсилає СИРІ результати раунду (score/moves/round/won) на Edge Function
    // award-game-result, яка сама — на сервері — рахує нагороду за формулою
    // гри і сама пише її в базу. Це замінює клієнтське обчислення "earned":
    // консольний читер більше не може просто підсунути своє число монет,
    // бо клієнт більше не вирішує, скільки монет дати.
    // Повертає підтверджену сервером кількість монет, або null якщо
    // офлайн/не залогінений/помилка мережі — тоді виклик на боці гри сам
    // підставляє локально пораховане значення як запасний варіант.
    async submitGameResult(game, metrics) {
      // Раунд щойно завершився (локальні лічильники/рекорди вже оновлені
      // кожною грою до цього виклику) — переперевіряємо ачивки/квести
      // прямо зараз, а не чекаємо наступного перезавантаження сторінки.
      if (window.Engine) Engine.checkRewards();
      if (!supa || !this.user) return null;
      try {
        const { data: { session } } = await supa.auth.getSession();
        if (!session) return null;
        const resp = await fetch(SUPA_URL + '/functions/v1/award-game-result', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + session.access_token,
            'apikey': SUPA_KEY
          },
          body: JSON.stringify({ game, metrics })
        });
        if (!resp.ok) { console.warn('[koinzal] award-game-result failed:', resp.status); return null; }
        const json = await resp.json();
        if (typeof json.earned !== 'number') return null;
        // синхронізуємо локальний кеш, щоб наступний звичайний push() не
        // "перезаписав" авторитетне серверне число застарілим локальним
        this.schedulePush();
        return json.earned;
      } catch (e) {
        console.warn('[koinzal] award-game-result threw:', e);
        return null;
      }
    },

    // Ігрові рекорди/прапорці поза префіксом "koinzal_" — те саме, що й
    // список у settings.html, тримаємо тут теж, бо resetProgress() сам
    // відповідає за повну локальну очистку (щоб не лишалось вікна для
    // гонки між "хтось почистив local" і "ми відправили на сервер").
    RESET_EXTRA_KEYS: [
      'snake_best', 'tetris_best', '2048_best', 'flappy_best', 'simon_best', 'pong_wins',
      'spaceshooter_best', 'minesweeper_wins', 'moles_best', 'memory_best_moves',
      'arkanoid_won', 'platformer_won', 'puzzle15_solved',
      'played_late_night', 'played_early_morning',
      '1024_tile_reached', '2048_tile_reached', '4096_tile_reached'
    ],
    _clearAllLocalProgress() {
      try {
        const toRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.startsWith('koinzal_') || this.RESET_EXTRA_KEYS.includes(k))) toRemove.push(k);
        }
        toRemove.forEach(k => localStorage.removeItem(k));
      } catch (e) {}
    },

    // Повне скидання прогресу ("Налаштування → Скинути весь прогрес").
    // Guard-тригери на profiles/public_stats (анти-чит від зворотного
    // читерства — підробка спадання монет/XP/рекордів) блокують будь-який
    // UPDATE, що ЗМЕНШУЄ накопичені значення, тому звичайний push() з
    // порожнім знімком сервер просто відхиляє — і старі цифри повертаються
    // назад при наступному pull(). Єдиний легітимний шлях: видалити рядки
    // гравця (RLS дозволяє видаляти лише свій власний рядок) і одразу
    // створити їх заново — INSERT-гілка тих самих тригерів не перевіряє
    // "не може зменшуватись".
    //
    // Очистку localStorage робимо ТУТ, а не в коді сторінки, і ОБОВ'ЯЗКОВО
    // після очікування будь-якого фонового _authSyncPromise (вхід/вихід,
    // що саме зараз міг запустити pull() з іншого акаунта) — інакше той
    // pull() може "проскочити" між чищенням і відправкою й повернути старі
    // дані просто в процесі скидання.
    async resetProgress() {
      if (this._authSyncPromise) { try { await this._authSyncPromise; } catch (e) {} }
      this._clearAllLocalProgress();
      if (!supa || !this.user) return;
      try { await supa.from('profiles').delete().eq('id', this.user.id); } catch (e) {}
      try { await supa.from('public_stats').delete().eq('id', this.user.id); } catch (e) {}
      try { await this.push(); } catch (e) {}
      try { await this.pushPublicStats(); } catch (e) {}
    },

    // Топ гравців за рівнем (тайбрейк — XP). Публічний запит, працює й без входу.
    async fetchLeaderboard(limit) {
      if (!supa) return [];
      const { data, error } = await supa.from('public_stats')
        .select('id,name,avatar_url,level,xp,achievements')
        .order('level', { ascending: false })
        .order('xp', { ascending: false })
        .limit(limit || 50);
      if (error) console.error('[koinzal] fetchLeaderboard failed:', error);
      return (!error && data) ? data : [];
    },

    // Публічний профіль одного гравця за id — для сторінки player.html.
    async fetchPlayer(id) {
      if (!supa) return null;
      const { data, error } = await supa.from('public_stats').select('*').eq('id', id).maybeSingle();
      if (error) console.error('[koinzal] fetchPlayer failed:', error);
      return (!error && data) ? data : null;
    },

    // Місце гравця в загальному рейтингу (той самий порядок, що й на leaderboard.html) + скільки всього гравців.
    async fetchPlayerRank(id) {
      if (!supa) return null;
      const { data, error } = await supa.from('public_stats')
        .select('id')
        .order('level', { ascending: false })
        .order('xp', { ascending: false });
      if (error || !data) { console.error('[koinzal] fetchPlayerRank failed:', error); return null; }
      const idx = data.findIndex(row => row.id === id);
      if (idx === -1) return null;
      return { rank: idx + 1, total: data.length };
    }
  };

  // Віджет входу: <button>Google</button> <button>GitHub</button>,
  // після входу — email/нік і кнопка "Вийти".
  function mountAuthWidget(container) {
    const wrap = document.createElement('div');
    wrap.className = 'auth-widget';
    wrap.style.cssText = 'display:flex;align-items:center;gap:8px;justify-content:center;margin-top:14px;flex-wrap:wrap;';

    function paint() {
      const u = SupaSync.user;
      if (u) {
        const rawLabel = u.email || (u.user_metadata && u.user_metadata.user_name) || 'Профіль';
        const label = (window.Engine && Engine.escapeHtml) ? Engine.escapeHtml(rawLabel) : rawLabel;
        wrap.innerHTML = `<span style="font-family:var(--font-display);font-weight:700;font-size:12.5px;color:var(--text-dim);">${label}</span>
          <button id="authOut" style="font-family:var(--font-display);font-weight:700;font-size:12px;padding:8px 12px;background:var(--bg-panel-raised);color:var(--text);border:1px solid var(--line);border-radius:8px;cursor:pointer;">Вийти</button>`;
        wrap.querySelector('#authOut').onclick = () => SupaSync.signOut();
      } else {
        wrap.innerHTML = `<button id="authGoogle" style="font-family:var(--font-display);font-weight:700;font-size:12px;padding:8px 12px;background:var(--bg-panel-raised);color:var(--text);border:1px solid var(--line);border-radius:8px;cursor:pointer;">Увійти через Google</button>
          <button id="authGithub" style="font-family:var(--font-display);font-weight:700;font-size:12px;padding:8px 12px;background:var(--bg-panel-raised);color:var(--text);border:1px solid var(--line);border-radius:8px;cursor:pointer;">Увійти через GitHub</button>`;
        wrap.querySelector('#authGoogle').onclick = () => SupaSync.signInGoogle();
        wrap.querySelector('#authGithub').onclick = () => SupaSync.signInGithub();
      }
    }
    paint();
    window.addEventListener('supa-auth-change', paint);
    container.appendChild(wrap);
    return wrap;
  }

  window.SupaSync = SupaSync;
  window.mountAuthWidget = mountAuthWidget;

  document.addEventListener('DOMContentLoaded', () => {
    SupaSync.init();
    window.addEventListener('beforeunload', () => { SupaSync.push(); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') SupaSync.push();
    });
    setInterval(() => SupaSync.push(), 30000);
  });
})();
