import { createIdentityWriter, loadAccount, request, taskFields } from "./account.js";

async function mountAtomicTasks(root, signal) {
    const find = id => root.querySelector("#" + id);
    const listen = (target, event, listener) => target.addEventListener(event, listener, { signal });
    let accountId;
    let dateFormatter;
    let accountDate;
    let demoMode = false;
    let busy = false;
    let needsRefresh = false;
    let identityEdited = false;
    const pendingRequests = new Map();
    const accountReflectionDrafts = new Map();
    const demoReflectionDrafts = new Map();
    const reflectionDrafts = () => demoMode ? demoReflectionDrafts : accountReflectionDrafts;

    const BULAN_PENDEK = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const BULAN_PANJANG = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    const SWATCH_COLORS = ['#2EE59D', '#38BDF8', '#A78BFA', '#FBBF24', '#F87171', '#FB923C', '#E879F9'];

    /* ==========================================================================
       UTILITAS TANGGAL (FORMAT YYYY-MM-DD LOKAL)
       ========================================================================== */
    function getTodayISO() {
        return dateFormatter.format(new Date());
    }

    function getOffsetISO(daysOffset) {
        const date = parseISO(getTodayISO());
        date.setUTCDate(date.getUTCDate() + daysOffset);
        return date.toISOString().slice(0, 10);
    }

    function parseISO(isoStr) {
        return new Date(`${isoStr}T00:00:00Z`);
    }

    function formatShortDateID(isoStr) {
        const d = parseISO(isoStr);
        return `${d.getUTCDate()} ${BULAN_PENDEK[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    }

    function formatHumanDateID(isoStr) {
        const today = getTodayISO();
        const tomorrow = getOffsetISO(1);
        const yesterday = getOffsetISO(-1);
        const shortStr = formatShortDateID(isoStr);
        if (isoStr === today) return `Hari ini (${shortStr})`;
        if (isoStr === tomorrow) return `Besok (${shortStr})`;
        if (isoStr === yesterday) return `Kemarin (${shortStr})`;
        return shortStr;
    }

    function formatMonthYearID(isoStr) {
        const d = parseISO(isoStr);
        return `${BULAN_PANJANG[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    }

    function escapeHTML(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function generateId(prefix) {
        return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    }

    /* ==========================================================================
       DATA DEFAULT & STATE APLIKASI
       ========================================================================== */
    function getDefaultCategories() {
        return [
            { id: 'cat-kerja', name: 'Kerja', color: '#2EE59D' },
            { id: 'cat-pribadi', name: 'Pribadi', color: '#38BDF8' },
            { id: 'cat-belajar', name: 'Belajar', color: '#A78BFA' },
            { id: 'cat-kesehatan', name: 'Kesehatan', color: '#FBBF24' },
            { id: 'cat-keuangan', name: 'Keuangan', color: '#FB923C' }
        ];
    }

    function createDemoState() {
        const today = getTodayISO();
        const tomorrow = getOffsetISO(1);
        const yesterday = getOffsetISO(-1);

        return {
            selectedDate: today,
            targetAddDate: tomorrow,
            isAddPanelOpen: true,
            filterStatus: 'all',
            filterCategory: 'all',
            searchQuery: '',
            selectedSwatch: SWATCH_COLORS[0],
            identityStatement: 'Saya adalah seseorang yang selalu menuntaskan langkah kecil setiap hari dengan konsisten.',
            categories: getDefaultCategories(),
            tasksByDate: {
                [today]: [
                    {
                        id: 't-1',
                        title: 'Baca 2 halaman buku Atomic Habits sebelum membuka ponsel',
                        categoryId: 'cat-belajar',
                        priority: 'Tinggi',
                        isTwoMinute: true,
                        stacking: 'Menuang air putih / kopi di pagi hari',
                        completed: true
                    },
                    {
                        id: 't-2',
                        title: 'Tentukan 1 prioritas utama hari ini dalam 1 kalimat singkat',
                        categoryId: 'cat-kerja',
                        priority: 'Tinggi',
                        isTwoMinute: true,
                        stacking: 'Membuka laptop di meja kerja',
                        completed: false
                    },
                    {
                        id: 't-3',
                        title: 'Peregangan ringan selama 2 menit di sela pekerjaan',
                        categoryId: 'cat-kesehatan',
                        priority: 'Sedang',
                        isTwoMinute: true,
                        stacking: 'Selesai makan siang',
                        completed: false
                    }
                ],
                [tomorrow]: [
                    {
                        id: 't-tmr-1',
                        title: 'Mulai sesi fokus 25 menit pada pekerjaan terpenting pagi hari',
                        categoryId: 'cat-kerja',
                        priority: 'Tinggi',
                        isTwoMinute: false,
                        stacking: 'Sarapan pagi dan menyiapkan air minum',
                        completed: false
                    },
                    {
                        id: 't-tmr-2',
                        title: 'Catat pengeluaran harian selama 2 menit',
                        categoryId: 'cat-keuangan',
                        priority: 'Rendah',
                        isTwoMinute: true,
                        stacking: 'Makan malam selesai',
                        completed: false
                    }
                ],
                [yesterday]: [
                    {
                        id: 't-prev-1',
                        title: 'Rapikan meja kerja 2 menit sebelum tidur',
                        categoryId: 'cat-pribadi',
                        priority: 'Sedang',
                        isTwoMinute: true,
                        stacking: 'Mematikan layar komputer',
                        completed: true
                    }
                ]
            },
            reflectionsByDate: {
                [today]: 'Letakkan buku bacaan tepat di atas bantal agar malam ini langsung terbaca sebelum tidur.',
                [yesterday]: 'Siapkan botol air minum di meja kerja sejak malam sebelumnya.'
            }
        };
    }

    let state;
    let confirmCallback = null;

    function demoStorageKey() {
        return `tasks-atomic-demo:${accountId}`;
    }

    function loadDemoState() {
        try {
            const raw = localStorage.getItem(demoStorageKey());
            if (raw) {
                const parsed = JSON.parse(raw);
                return {
                    ...createDemoState(),
                    ...parsed,
                    selectedDate: getTodayISO(),
                    targetAddDate: getOffsetISO(1)
                };
            }
        } catch (err) {
            console.error('Gagal membaca data contoh:', err);
        }
        return createDemoState();
    }

    function saveDemoState() {
        try {
            localStorage.setItem(demoStorageKey(), JSON.stringify(state));
        } catch (err) {
            console.error('Gagal menyimpan data contoh:', err);
        }
    }

    function applyAccountSnapshot(snapshot, reset = false) {
        const { selectedDate, identityStatement, categories, tasksByDate, reflectionsByDate, stats } = snapshot;
        const display = reset ? {
            targetAddDate: getOffsetISO(1),
            isAddPanelOpen: true,
            filterStatus: 'all',
            filterCategory: 'all',
            searchQuery: '',
            selectedSwatch: SWATCH_COLORS[0],
        } : state;
        state = {
            ...display, selectedDate, categories, tasksByDate, reflectionsByDate, stats,
            identityStatement: !reset && identityEdited ? state.identityStatement : identityStatement,
        };
        needsRefresh = false;
        if (!categories.some(({ id }) => id === state.filterCategory)) state.filterCategory = 'all';
    }

    function reportError(error) {
        if (error.sessionChanged) {
            document.body.hidden = true;
            location.reload();
            return;
        }
        showToast(error.message || 'Jadwal belum bisa dimuat. Coba lagi.', { isError: true });
    }

    function updateURL() {
        if (signal.aborted) return;
        const url = new URL(location.href);
        if (url.pathname !== '/tasks') return;
        url.searchParams.set('date', state.selectedDate);
        if (demoMode) url.searchParams.set('demo', '1');
        else url.searchParams.delete('demo');
        history.replaceState(null, '', url);
    }

    async function navigate(date) {
        if (busy) return;
        if (demoMode) {
            state.selectedDate = date;
        } else {
            busy = true;
            try {
                applyAccountSnapshot(await loadAccount(date, accountId));
                accountDate = state.selectedDate;
            } catch (error) {
                reportError(error);
            } finally {
                busy = false;
            }
        }
        updateURL();
        renderAll();
    }

    async function persist({ path, method, data, idempotent = false }, updateDemo) {
        if (demoMode) {
            updateDemo();
            saveDemoState();
            return true;
        }
        if (busy) return false;
        if (needsRefresh) {
            await navigate(state.selectedDate);
            showToast(needsRefresh ? 'Jadwal belum diperbarui. Coba lagi.' : 'Jadwal sudah diperbarui. Ulangi tindakan jika masih diperlukan.');
            return false;
        }
        busy = true;
        const key = idempotent ? JSON.stringify([path, data]) : undefined;
        if (key && !pendingRequests.has(key)) pendingRequests.set(key, crypto.randomUUID());
        try {
            const result = await request(path, method, key ? { ...data, requestId: pendingRequests.get(key) } : data, false, accountId);
            if (key) pendingRequests.delete(key);
            try {
                applyAccountSnapshot(await loadAccount(state.selectedDate, accountId));
            } catch (error) {
                if (error.sessionChanged) reportError(error);
                needsRefresh = true;
                showToast('Perubahan tersimpan, tetapi jadwal belum diperbarui. Muat ulang halaman.', { isError: true });
            }
            return result ?? true;
        } catch (error) {
            reportError(error);
            return false;
        } finally {
            busy = false;
        }
    }

    const identityWriter = createIdentityWriter(
        identity => request('/atomic', 'PATCH', { identity }, true, accountId),
        reportError,
    );
    signal.addEventListener('abort', () => { void identityWriter.flush(); }, { once: true });

    async function openDemo(demoState) {
        if (busy) return false;
        if (!demoMode) {
            busy = true;
            await identityWriter.flush();
            busy = false;
        }
        demoMode = true;
        demoReflectionDrafts.clear();
        state = demoState;
        saveDemoState();
        updateURL();
        renderAll();
        return true;
    }

    async function exitDemo() {
        if (busy || !demoMode) return;
        busy = true;
        try {
            const snapshot = await loadAccount(accountDate, accountId);
            applyAccountSnapshot(snapshot, true);
            demoMode = false;
            identityEdited = false;
            updateURL();
            renderAll();
        } catch (error) {
            reportError(error);
        } finally {
            busy = false;
        }
    }

    function getTasksForDate(dateISO) {
        if (!Array.isArray(state.tasksByDate[dateISO])) {
            state.tasksByDate[dateISO] = [];
        }
        return state.tasksByDate[dateISO];
    }

    function getCategoryById(catId) {
        return state.categories.find(c => c.id === catId) || { id: 'cat-default', name: 'Umum', color: '#94A3B8' };
    }

    /* ==========================================================================
       PERHITUNGAN STREAK, NEVER MISS TWICE, & SUARA IDENTITAS
       ========================================================================== */
    function calculateStats() {
        if (!demoMode) return state.stats;
        const today = getTodayISO();
        let totalCompletedAllTime = 0;
        Object.entries(state.tasksByDate).forEach(([date, list]) => {
            if (date <= today && Array.isArray(list)) {
                list.forEach(t => {
                    if (t.completed) totalCompletedAllTime++;
                });
            }
        });

        const hasDoneOnDate = (iso) => {
            const list = state.tasksByDate[iso];
            return Array.isArray(list) && list.some(t => t.completed);
        };

        // Current Streak (dihitung mundur dari hari ini atau kemarin jika hari ini belum selesai)
        const yesterday = getOffsetISO(-1);
        let currentStreak = 0;
        let checkOffset = hasDoneOnDate(today) ? 0 : (hasDoneOnDate(yesterday) ? -1 : null);

        if (checkOffset !== null) {
            while (hasDoneOnDate(getOffsetISO(checkOffset))) {
                currentStreak++;
                checkOffset--;
            }
        }

        // Best Streak dari seluruh tanggal yang pernah memiliki tugas selesai
        const activeDates = Object.keys(state.tasksByDate)
            .filter(d => d <= today && hasDoneOnDate(d))
            .sort();

        let bestStreak = 0;
        let run = 0;
        let prevTime = null;
        activeDates.forEach(iso => {
            const t = parseISO(iso).getTime();
            if (prevTime !== null && Math.round((t - prevTime) / 86400000) === 1) {
                run++;
            } else {
                run = 1;
            }
            if (run > bestStreak) bestStreak = run;
            prevTime = t;
        });

        // Never Miss Twice: kemarin punya rencana tapi 0 selesai, dan hari ini belum ada yang selesai
        const yList = state.tasksByDate[yesterday];
        const missedYesterday = Array.isArray(yList) && yList.length > 0 && !yList.some(t => t.completed);
        const showNeverMissWarning = missedYesterday && !hasDoneOnDate(today);

        return { totalCompletedAllTime, currentStreak, bestStreak, showNeverMissWarning };
    }

    /* ==========================================================================
       RENDER UI
       ========================================================================== */
    function renderAll() {
        if (signal.aborted) return;
        find('demo-notice').hidden = !demoMode;
        find('search-input').value = state.searchQuery;
        root.querySelectorAll('.status-tab').forEach(tab => {
            const selected = tab.dataset.status === state.filterStatus;
            tab.classList.toggle('active', selected);
            tab.setAttribute('aria-selected', String(selected));
        });
        renderIdentity();
        renderDateNavigation();
        renderExecutionAndStreak();
        renderAddPanelControls();
        renderCategoryDropdowns();
        renderTaskList();
        renderReflection();
        renderHistory();
    }

    function renderIdentity() {
        const input = find('identity-input');
        if (document.activeElement !== input) {
            input.value = state.identityStatement || '';
        }
        const stats = calculateStats();
        find('identity-votes-count').textContent = stats.totalCompletedAllTime;
    }

    function renderDateNavigation() {
        const today = getTodayISO();
        const tomorrow = getOffsetISO(1);

        find('plan-date-input').value = state.selectedDate;
        find('btn-nav-today').classList.toggle('active', state.selectedDate === today);
        find('btn-nav-tomorrow').classList.toggle('active', state.selectedDate === tomorrow);

        find('viewing-date-label').textContent = formatHumanDateID(state.selectedDate);
        find('activities-date-subtitle').textContent = formatHumanDateID(state.selectedDate);
    }

    function renderExecutionAndStreak() {
        const tasks = getTasksForDate(state.selectedDate);
        const total = tasks.length;
        const done = tasks.filter(t => t.completed).length;
        const pct = total === 0 ? 0 : Math.round((done / total) * 100);

        const summaryEl = find('execution-summary-text');
        const percentEl = find('execution-percent-text');
        const fillEl = find('execution-progress-fill');

        if (total === 0) {
            summaryEl.textContent = 'Belum ada rencana';
        } else {
            summaryEl.textContent = `${done} dari ${total} kegiatan terlaksana`;
        }

        percentEl.textContent = `${pct}%`;
        fillEl.style.width = `${pct}%`;

        const stats = calculateStats();
        find('streak-current-badge').textContent = `Streak: ${stats.currentStreak} hari`;
        find('streak-best-badge').textContent = `Terbaik: ${stats.bestStreak} hari`;

        const alertEl = find('never-miss-alert');
        alertEl.classList.toggle('visible', stats.showNeverMissWarning);
    }

    function renderAddPanelControls() {
        const panel = find('add-form-panel');
        panel.classList.toggle('hidden', !state.isAddPanelOpen);

        const today = getTodayISO();
        const tomorrow = getOffsetISO(1);
        if (!state.targetAddDate) state.targetAddDate = tomorrow;

        find('btn-target-today').classList.toggle('active', state.targetAddDate === today);
        find('btn-target-tomorrow').classList.toggle('active', state.targetAddDate === tomorrow);
        find('target-date-picker').value = state.targetAddDate;
        find('target-date-preview').textContent = `Target: ${formatHumanDateID(state.targetAddDate)}`;
    }

    function renderCategoryDropdowns() {
        const newCatSelect = find('new-task-category');
        const filterCatSelect = find('filter-category-select');
        const editCatSelect = find('edit-task-category');

        const prevNew = newCatSelect.value;
        const prevEdit = editCatSelect.value;

        const optionsHTML = state.categories.map(c => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.name)}</option>`).join('');
        newCatSelect.innerHTML = optionsHTML;
        editCatSelect.innerHTML = optionsHTML;

        if (prevNew && state.categories.some(c => c.id === prevNew)) newCatSelect.value = prevNew;
        else if (!demoMode) {
            const general = state.categories.find(c => c.kind === 'GENERAL');
            if (general) newCatSelect.value = general.id;
        }
        if (prevEdit && state.categories.some(c => c.id === prevEdit)) editCatSelect.value = prevEdit;

        filterCatSelect.innerHTML = `<option value="all">Semua jenis</option>` + optionsHTML;
        filterCatSelect.value = state.filterCategory;
    }

    function renderTaskList() {
        const container = find('task-list-container');
        const allTasks = getTasksForDate(state.selectedDate);
        const query = state.searchQuery.trim().toLowerCase();

        const filtered = allTasks.filter(task => {
            if (state.filterStatus === 'active' && task.completed) return false;
            if (state.filterStatus === 'completed' && !task.completed) return false;
            if (state.filterStatus === 'twominute' && !task.isTwoMinute) return false;
            if (state.filterCategory !== 'all' && task.categoryId !== state.filterCategory) return false;
            if (query) {
                const hay = `${task.title} ${task.stacking || ''}`.toLowerCase();
                if (!hay.includes(query)) return false;
            }
            return true;
        });

        if (allTasks.length === 0) {
            container.innerHTML = `
                <div class="empty-state">
                    Belum ada kegiatan pada <strong>${escapeHTML(formatHumanDateID(state.selectedDate))}</strong>.<br>
                    Gunakan tombol <strong>+ Tambah kegiatan</strong> untuk merencanakan hari ini atau besok.
                </div>
            `;
            return;
        }

        if (filtered.length === 0) {
            container.innerHTML = `
                <div class="empty-state">
                    Tidak ada kegiatan yang sesuai dengan filter atau kata kunci pencarian saat ini.
                </div>
            `;
            return;
        }

        container.innerHTML = filtered.map(task => {
            const cat = task.category ?? getCategoryById(task.categoryId);
            const prioClass = task.priority === 'Tinggi'
                ? 'badge-priority-tinggi'
                : (task.priority === 'Rendah' ? 'badge-priority-rendah' : 'badge-priority-sedang');

            return `
                <article class="task-item ${task.completed ? 'completed' : ''}" data-id="${escapeHTML(task.id)}">
                    <div class="task-left">
                        <button type="button" class="task-check-btn ${task.completed ? 'checked' : ''}" data-action="toggle" aria-label="Tandai selesai" aria-pressed="${Boolean(task.completed)}">
                            ${task.completed ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>' : ''}
                        </button>
                        <div class="task-content">
                            <div class="task-title">${escapeHTML(task.title)}</div>
                            <div class="task-badges">
                                <span class="badge">
                                    <span class="cat-dot" style="background-color:${escapeHTML(cat.color)};"></span>
                                    ${escapeHTML(cat.name)}
                                </span>
                                <span class="badge ${prioClass}">${escapeHTML(task.priority)}</span>
                                ${task.isTwoMinute ? '<span class="badge badge-2min">⚡ &lt; 2 Menit</span>' : ''}
                            </div>
                            ${task.stacking ? `
                                <div class="task-stacking">
                                    <span>🔗 Setelah <strong>${escapeHTML(task.stacking)}</strong></span>
                                </div>
                            ` : ''}
                        </div>
                    </div>
                    <div class="task-actions">
                        <button type="button" class="icon-btn" data-action="edit" title="Edit atau pindah tanggal" aria-label="Edit kegiatan">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
                        </button>
                        <button type="button" class="icon-btn delete" data-action="delete" title="Hapus kegiatan" aria-label="Hapus kegiatan">
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                        </button>
                    </div>
                </article>
            `;
        }).join('');
    }

    function renderReflection() {
        const textarea = find('reflection-textarea');
        const date = state.selectedDate;
        const value = reflectionDrafts().get(date) ?? state.reflectionsByDate[date] ?? '';
        if (textarea.value !== value) textarea.value = value;
        const previousDate = parseISO(date);
        previousDate.setUTCDate(previousDate.getUTCDate() - 1);
        const previous = state.reflectionsByDate[previousDate.toISOString().slice(0, 10)];
        find('previous-reflection-text').textContent = previous ?? '';
        find('previous-reflection').hidden = demoMode || !previous;
    }

    function renderHistory() {
        const monthPrefix = state.selectedDate.slice(0, 7); // YYYY-MM
        find('history-month-label').textContent = formatMonthYearID(state.selectedDate);

        const dateSet = new Set();
        Object.keys(state.tasksByDate).forEach(d => {
            if (d.startsWith(monthPrefix) && Array.isArray(state.tasksByDate[d]) && state.tasksByDate[d].length > 0) {
                dateSet.add(d);
            }
        });
        Object.keys(state.reflectionsByDate).forEach(d => {
            if (d.startsWith(monthPrefix) && (state.reflectionsByDate[d] || '').trim().length > 0) {
                dateSet.add(d);
            }
        });

        const sortedDates = Array.from(dateSet).sort().reverse();
        const container = find('history-list-container');

        if (sortedDates.length === 0) {
            container.innerHTML = `<div style="font-size:0.8rem;color:var(--text-secondary);">Belum ada riwayat bulan ini.</div>`;
            return;
        }

        container.innerHTML = sortedDates.map(iso => {
            const list = state.tasksByDate[iso] || [];
            const total = list.length;
            const done = list.filter(t => t.completed).length;
            const hasRef = Boolean((state.reflectionsByDate[iso] || '').trim());
            const isSelected = iso === state.selectedDate;
            const allDone = total > 0 && done === total;

            const badgeText = total > 0 ? `${done}/${total} selesai` : 'Refleksi';
            const subText = total > 0
                ? `${total} rencana${hasRef ? ' • + refleksi' : ''}`
                : 'Catatan refleksi 1%';

            return `
                <button type="button" class="history-item ${isSelected ? 'active' : ''}" data-history-date="${escapeHTML(iso)}">
                    <div>
                        <div class="history-date-title">${escapeHTML(formatHumanDateID(iso))}</div>
                        <div class="history-date-meta">${escapeHTML(subText)}</div>
                    </div>
                    <span class="history-badge ${allDone ? 'done' : ''}">${escapeHTML(badgeText)}</span>
                </button>
            `;
        }).join('');
    }

    function renderCategoryModalList() {
        const swatchContainer = find('cat-color-swatches');
        swatchContainer.innerHTML = SWATCH_COLORS.map(hex => `
            <button type="button" class="swatch-btn ${state.selectedSwatch === hex ? 'selected' : ''}"
                style="background-color:${hex};" data-swatch="${hex}" aria-label="Pilih warna ${hex}"></button>
        `).join('');

        const listContainer = find('category-manage-list');
        listContainer.innerHTML = state.categories.map(cat => `
            <div class="category-row">
                <div style="display:flex;align-items:center;gap:8px;">
                    <span class="cat-dot" style="background-color:${escapeHTML(cat.color)};width:10px;height:10px;"></span>
                    <span style="font-weight:600;">${escapeHTML(cat.name)}</span>
                </div>
                ${state.categories.length > 1 ? `
                    <button type="button" class="icon-btn delete" data-del-cat="${escapeHTML(cat.id)}" title="Hapus jenis">✕</button>
                ` : '<span style="font-size:0.72rem;color:var(--text-muted);">Default</span>'}
            </div>
        `).join('');
    }

    /* ==========================================================================
       TOAST & MODAL HELPERS
       ========================================================================== */
    function showToast(message, options = {}) {
        const dialog = root.querySelector('dialog[open]');
        const container = dialog?.querySelector('.modal-toast') ?? find('toast-container');
        const toast = document.createElement('div');
        toast.className = `toast ${options.isError ? 'error' : ''}`;

        const textSpan = document.createElement('span');
        textSpan.textContent = message;
        toast.appendChild(textSpan);

        if (options.actionLabel && typeof options.onAction === 'function') {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'toast-action';
            btn.textContent = options.actionLabel;
            listen(btn, 'click', () => {
                options.onAction();
                toast.remove();
            });
            toast.appendChild(btn);
        }

        container.appendChild(toast);
        setTimeout(() => {
            if (toast.parentNode) toast.remove();
        }, options.actionLabel ? 4200 : 2600);
    }

    function openConfirmModal(title, message, onConfirm) {
        find('modal-confirm-title').textContent = title;
        find('modal-confirm-message').textContent = message;
        confirmCallback = onConfirm;
        find('modal-confirm').showModal();
    }

    function closeConfirmModal() {
        find('modal-confirm').close();
        confirmCallback = null;
    }

    function syncEditModalDateButtons(dateISO) {
        const today = getTodayISO();
        const tomorrow = getOffsetISO(1);
        find('btn-edit-today').classList.toggle('active', dateISO === today);
        find('btn-edit-tomorrow').classList.toggle('active', dateISO === tomorrow);
    }

    /* ==========================================================================
       EVENT LISTENERS
       ========================================================================== */
    function bindEvents() {
        // 1. Identitas
        listen(find('identity-input'), 'input', (e) => {
            state.identityStatement = e.target.value;
            if (demoMode) saveDemoState();
            else {
                identityEdited = true;
                identityWriter.write(state.identityStatement);
            }
        });
        listen(window, 'pagehide', identityWriter.flush);

        // 2. Navigasi Tanggal Rencana
        listen(find('btn-view-date'), 'click', () => {
            const val = find('plan-date-input').value;
            if (val) void navigate(val);
        });

        listen(find('plan-date-input'), 'change', (e) => {
            if (e.target.value) void navigate(e.target.value);
        });

        listen(find('btn-nav-today'), 'click', () => {
            void navigate(getTodayISO());
        });

        listen(find('btn-nav-tomorrow'), 'click', () => {
            void navigate(getOffsetISO(1));
        });

        // 3. Toggle Panel Tambah Kegiatan & Target Tanggal Lintas Hari
        listen(find('btn-toggle-add-panel'), 'click', () => {
            state.isAddPanelOpen = !state.isAddPanelOpen;
            renderAddPanelControls();
            if (state.isAddPanelOpen) {
                find('new-task-title').focus();
            }
        });

        listen(find('btn-close-add-panel'), 'click', () => {
            state.isAddPanelOpen = false;
            renderAddPanelControls();
        });

        listen(find('btn-target-today'), 'click', () => {
            state.targetAddDate = getTodayISO();
            renderAddPanelControls();
        });

        listen(find('btn-target-tomorrow'), 'click', () => {
            state.targetAddDate = getOffsetISO(1);
            renderAddPanelControls();
        });

        listen(find('target-date-picker'), 'change', (e) => {
            if (e.target.value) {
                state.targetAddDate = e.target.value;
                renderAddPanelControls();
            }
        });

        // 4. Submit Form Tambah Kegiatan
        listen(find('add-task-form'), 'submit', async (e) => {
            e.preventDefault();
            const titleEl = find('new-task-title');
            const title = titleEl.value.trim();
            if (!title) return;

            const targetDate = state.targetAddDate || state.selectedDate;
            const newTask = {
                id: generateId('task'),
                title,
                categoryId: find('new-task-category').value,
                priority: find('new-task-priority').value,
                isTwoMinute: find('new-task-2min').checked,
                stacking: find('new-task-stacking').value.trim(),
                completed: false
            };

            const saved = await persist({
                path: '', method: 'POST', data: taskFields(newTask, targetDate), idempotent: true,
            }, () => getTasksForDate(targetDate).unshift(newTask));
            if (!saved) return;

            titleEl.value = '';
            find('new-task-2min').checked = false;
            find('new-task-stacking').value = '';

            renderAll();

            if (targetDate !== state.selectedDate) {
                const isTomorrow = targetDate === getOffsetISO(1);
                showToast(`Dijadwalkan ke ${formatHumanDateID(targetDate)}`, {
                    actionLabel: isTomorrow ? 'Lihat Besok' : 'Buka Tanggal',
                    onAction: () => navigate(targetDate)
                });
            } else {
                showToast('Kegiatan ditambahkan ke jadwal hari ini');
            }
        });

        // 5. Pencarian & Filter
        listen(find('search-input'), 'input', (e) => {
            state.searchQuery = e.target.value;
            renderTaskList();
        });

        listen(find('filter-category-select'), 'change', (e) => {
            state.filterCategory = e.target.value;
            renderTaskList();
        });

        root.querySelectorAll('.status-tab').forEach(btn => {
            listen(btn, 'click', () => {
                state.filterStatus = btn.dataset.status;
                root.querySelectorAll('.status-tab').forEach(tab => {
                    tab.classList.toggle('active', tab === btn);
                    tab.setAttribute('aria-selected', String(tab === btn));
                });
                renderTaskList();
            });
        });

        // 6. Aksi pada Item Kegiatan (Centang, Edit, Hapus)
        listen(find('task-list-container'), 'click', async (e) => {
            const actionBtn = e.target.closest('[data-action]');
            if (!actionBtn) return;

            const itemEl = actionBtn.closest('.task-item');
            if (!itemEl) return;
            const taskId = itemEl.dataset.id;
            const action = actionBtn.dataset.action;
            const list = getTasksForDate(state.selectedDate);
            const idx = list.findIndex(t => t.id === taskId);
            if (idx === -1) return;

            if (action === 'toggle') {
                const completed = !list[idx].completed;
                const saved = await persist({
                    path: `/${taskId}`, method: 'PATCH', data: { section: 'completion', completed },
                }, () => { list[idx].completed = completed; });
                if (!saved) return;
                renderAll();
                if (completed) {
                    showToast(state.selectedDate <= getTodayISO()
                        ? '+1 Suara Identitas! Terus jaga konsistensi 1%'
                        : 'Kegiatan ditandai selesai');
                }
            } else if (action === 'edit') {
                const task = list[idx];
                renderCategoryDropdowns();
                find('edit-task-id').value = task.id;
                find('edit-task-origin-date').value = state.selectedDate;
                find('edit-task-title').value = task.title;
                find('edit-task-date').value = state.selectedDate;
                syncEditModalDateButtons(state.selectedDate);
                const category = find('edit-task-category');
                if (!demoMode && !state.categories.some(({ id }) => id === task.categoryId)) {
                    category.add(new Option(task.category?.name ?? 'Umum', task.categoryId));
                }
                category.value = task.categoryId;
                find('edit-task-priority').value = task.priority;
                find('edit-task-2min').checked = Boolean(task.isTwoMinute);
                find('edit-task-stacking').value = task.stacking || '';
                const details = find('task-details-link');
                details.hidden = demoMode;
                details.href = `/tasks/details?date=${encodeURIComponent(state.selectedDate)}`;
                find('modal-edit-task').showModal();
            } else if (action === 'delete') {
                openConfirmModal(
                    'Hapus kegiatan?',
                    `Kegiatan "${list[idx].title}" akan dihapus dari jadwal ${formatHumanDateID(state.selectedDate)}.`,
                    async () => {
                        const saved = await persist({ path: `/${taskId}`, method: 'DELETE' }, () => list.splice(idx, 1));
                        if (!saved) return;
                        renderAll();
                        showToast('Kegiatan dihapus');
                    }
                );
            }
        });

        // 7. Modal Edit Kegiatan
        const editDateInput = find('edit-task-date');
        listen(find('btn-edit-today'), 'click', () => {
            editDateInput.value = getTodayISO();
            syncEditModalDateButtons(editDateInput.value);
        });
        listen(find('btn-edit-tomorrow'), 'click', () => {
            editDateInput.value = getOffsetISO(1);
            syncEditModalDateButtons(editDateInput.value);
        });
        listen(editDateInput, 'change', () => {
            syncEditModalDateButtons(editDateInput.value);
        });

        const closeEditModal = () => find('modal-edit-task').close();
        listen(find('btn-close-edit-modal'), 'click', closeEditModal);
        listen(find('btn-cancel-edit-modal'), 'click', closeEditModal);

        listen(find('edit-task-form'), 'submit', async (e) => {
            e.preventDefault();
            const id = find('edit-task-id').value;
            const originDate = find('edit-task-origin-date').value;
            const newDate = editDateInput.value || originDate;

            const originList = getTasksForDate(originDate);
            const idx = originList.findIndex(t => t.id === id);
            if (idx !== -1) {
                const updated = {
                    ...originList[idx],
                    title: find('edit-task-title').value.trim(),
                    categoryId: find('edit-task-category').value,
                    priority: find('edit-task-priority').value,
                    isTwoMinute: find('edit-task-2min').checked,
                    stacking: find('edit-task-stacking').value.trim()
                };

                const moved = newDate !== originDate;
                const saved = await persist({
                    path: `/${id}`, method: 'PATCH', data: { section: 'plan', ...taskFields(updated, newDate) },
                }, () => {
                    if (moved) {
                        originList.splice(idx, 1);
                        getTasksForDate(newDate).unshift(updated);
                    } else {
                        originList[idx] = updated;
                    }
                });
                if (!saved) return;
                closeEditModal();
                renderAll();
                if (needsRefresh) {
                    showToast('Perubahan tersimpan, tetapi jadwal belum diperbarui. Muat ulang halaman.', { isError: true });
                    return;
                }
                if (moved) {
                    showToast(`Dipindahkan ke ${formatHumanDateID(newDate)}`, {
                        actionLabel: 'Buka Tanggal',
                        onAction: () => navigate(newDate)
                    });
                } else {
                    showToast('Perubahan kegiatan disimpan');
                }
            } else {
                closeEditModal();
            }
        });

        // 8. Modal Kelola Jenis
        const openCatModal = () => {
            renderCategoryModalList();
            find('modal-categories').showModal();
        };
        const closeCatModal = () => find('modal-categories').close();

        listen(find('btn-open-categories'), 'click', openCatModal);
        listen(find('btn-close-cat-modal'), 'click', closeCatModal);

        listen(find('cat-color-swatches'), 'click', (e) => {
            const btn = e.target.closest('[data-swatch]');
            if (!btn) return;
            state.selectedSwatch = btn.dataset.swatch;
            renderCategoryModalList();
        });

        listen(find('add-category-form'), 'submit', async (e) => {
            e.preventDefault();
            const input = find('new-cat-name');
            const name = input.value.trim();
            if (!name) return;

            const color = state.selectedSwatch || SWATCH_COLORS[0];
            const saved = await persist({
                path: '/types', method: 'POST', data: { name, color, kind: 'GENERAL' },
            }, () => state.categories.push({ id: generateId('cat'), name, color }));
            if (!saved) return;
            input.value = '';
            renderCategoryModalList();
            renderCategoryDropdowns();
            showToast(`Jenis "${name}" ditambahkan`);
        });

        listen(find('category-manage-list'), 'click', async (e) => {
            const delBtn = e.target.closest('[data-del-cat]');
            if (!delBtn || state.categories.length <= 1) return;
            const catId = delBtn.dataset.delCat;
            const saved = await persist({
                path: `/types/${encodeURIComponent(catId)}`, method: 'DELETE',
            }, () => { state.categories = state.categories.filter(c => c.id !== catId); });
            if (!saved) return;
            if (state.filterCategory === catId) state.filterCategory = 'all';
            renderCategoryModalList();
            renderAll();
            showToast('Jenis kegiatan dihapus');
        });

        // 9. Refleksi 1% & Konversi Langsung ke Kegiatan Besok
        listen(find('reflection-textarea'), 'input', (e) => {
            reflectionDrafts().set(state.selectedDate, e.target.value);
        });

        listen(find('reflection-form'), 'submit', async (e) => {
            e.preventDefault();
            const draft = find('reflection-textarea').value;
            const val = draft.trim();
            const date = state.selectedDate;
            const saved = await persist({
                path: '/reflection', method: 'PUT', data: { date, reflection: val },
            }, () => { state.reflectionsByDate[date] = val; });
            if (!saved) return;
            if (needsRefresh) state.reflectionsByDate[date] = val;
            if (reflectionDrafts().get(date) === draft) reflectionDrafts().delete(date);
            renderReflection();
            renderHistory();
            showToast('Refleksi langkah perbaikan 1% disimpan');
        });

        listen(find('btn-reflection-to-tomorrow'), 'click', async () => {
            const textarea = find('reflection-textarea');
            const draft = textarea.value;
            const val = draft.trim();
            if (!val) {
                showToast('Tuliskan langkah perbaikan terlebih dahulu', { isError: true });
                textarea.focus();
                return;
            }

            const tomorrowISO = getOffsetISO(1);
            const date = state.selectedDate;
            const defaultCat = state.categories[0] ? state.categories[0].id : 'cat-pribadi';

            const saved = await persist({
                path: '/reflection', method: 'POST', data: { date, reflection: val }, idempotent: true,
            }, () => {
                state.reflectionsByDate[state.selectedDate] = val;
                getTasksForDate(tomorrowISO).unshift({
                    id: generateId('task'),
                    title: val,
                    categoryId: defaultCat,
                    priority: 'Tinggi',
                    isTwoMinute: true,
                    stacking: 'Refleksi perbaikan 1% hari sebelumnya',
                    completed: false
                });
            });
            if (!saved) return;
            if (needsRefresh) state.reflectionsByDate[date] = val;
            if (reflectionDrafts().get(date) === draft) reflectionDrafts().delete(date);
            renderAll();
            const savedDate = saved.date ?? tomorrowISO;
            showToast(`Refleksi dijadwalkan pada ${formatHumanDateID(savedDate)}.`, {
                actionLabel: 'Lihat Jadwal',
                onAction: () => navigate(savedDate)
            });
        });

        // 10. Klik Item Riwayat Rencana
        listen(find('history-list-container'), 'click', (e) => {
            const item = e.target.closest('[data-history-date]');
            if (!item) return;
            void navigate(item.dataset.historyDate);
        });

        // 11. Reset Contoh & Kosongkan Data
        listen(find('btn-reset-demo'), 'click', () => {
            openConfirmModal(
                'Muat Ulang Data Contoh?',
                'Buka mode contoh dan muat ulang contoh rencana untuk hari ini, kemarin, dan besok. Jadwal akun tetap utuh.',
                async () => {
                    if (await openDemo(createDemoState())) showToast('Data contoh berhasil dimuat ulang');
                }
            );
        });

        listen(find('btn-clear-all'), 'click', () => {
            openConfirmModal(
                'Kosongkan Data Contoh?',
                'Buka mode contoh dan kosongkan kegiatan, riwayat, dan suara identitas di sana. Jadwal akun tetap utuh.',
                async () => {
                    const opened = await openDemo({
                        selectedDate: getTodayISO(),
                        targetAddDate: getOffsetISO(1),
                        isAddPanelOpen: true,
                        filterStatus: 'all',
                        filterCategory: 'all',
                        searchQuery: '',
                        selectedSwatch: SWATCH_COLORS[0],
                        identityStatement: 'Saya adalah seseorang yang bertumbuh 1% lebih baik setiap hari.',
                        categories: getDefaultCategories(),
                        tasksByDate: {},
                        reflectionsByDate: {}
                    });
                    if (opened) showToast('Data contoh telah dikosongkan');
                }
            );
        });
        listen(find('btn-exit-demo'), 'click', exitDemo);

        // 12. Modal Konfirmasi & Tutup Backdrop
        listen(find('btn-close-confirm-modal'), 'click', closeConfirmModal);
        listen(find('btn-cancel-confirm'), 'click', closeConfirmModal);
        listen(find('btn-accept-confirm'), 'click', () => {
            const action = confirmCallback;
            closeConfirmModal();
            if (action) void action();
        });

        listen(find('modal-confirm'), 'close', () => { confirmCallback = null; });
        root.querySelectorAll('.modal-dialog').forEach(dialog => {
            listen(dialog, 'click', (e) => {
                if (e.target === dialog) dialog.close();
            });
        });
    }

    /* ==========================================================================
       INISIALISASI
       ========================================================================== */
    try {
        const params = new URLSearchParams(location.search);
        const requestedDate = params.get('date');
        const parsed = requestedDate && parseISO(requestedDate);
        const date = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(requestedDate) &&
            !requestedDate.startsWith('0000') && Number.isFinite(parsed.getTime()) &&
            parsed.toISOString().startsWith(requestedDate) ? requestedDate : undefined;
        const snapshot = await loadAccount(date);
        if (signal.aborted) return;
        accountId = snapshot.accountId;
        accountDate = snapshot.selectedDate;
        dateFormatter = new Intl.DateTimeFormat('sv-SE', {
            timeZone: snapshot.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
        });
        demoMode = params.get('demo') === '1';
        if (demoMode) {
            state = loadDemoState();
            state.selectedDate = date ?? getTodayISO();
        } else {
            applyAccountSnapshot(snapshot, true);
        }
        bindEvents();
        renderAll();
    } catch (error) {
        if (signal.aborted) return;
        find('load-error').hidden = false;
        reportError(error);
    }
}

class AtomicTasksPage extends HTMLElement {
    #lifecycle;

    connectedCallback() {
        if (this.#lifecycle) return;
        this.#lifecycle = new AbortController();
        void mountAtomicTasks(this, this.#lifecycle.signal);
    }

    disconnectedCallback() {
        this.#lifecycle?.abort();
        this.#lifecycle = undefined;
    }
}

customElements.define('atomic-tasks-page', AtomicTasksPage);
