let sheetJsRequest;
let sheetJsReady = false;
function loadSheetJs() {
    if (sheetJsRequest) return sheetJsRequest;
    sheetJsRequest = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        const fail = () => {
            clearTimeout(timer);
            script.onload = script.onerror = null;
            script.remove();
            reject(new Error('Excel 套件載入失敗，請檢查網路後重試'));
        };
        const timer = setTimeout(fail, 15000);
        script.src = 'https://cdn.sheetjs.com/xlsx-0.20.0/package/dist/xlsx.full.min.js';
        script.onerror = fail;
        script.onload = () => {
            const lib = window.XLSX;
            if (!lib?.read || !lib.writeFile || !lib.utils?.sheet_to_json || !lib.SSF?.parse_date_code) return fail();
            clearTimeout(timer);
            sheetJsReady = true;
            resolve();
        };
        document.head.appendChild(script);
    }).catch(error => {
        sheetJsRequest = null;
        throw error;
    });
    return sheetJsRequest;
}

// CSV 和 TXT 也沿用 SheetJS 解析。只在使用者操作時載入，不改動原有匯入驗證。
function bindSpreadsheetActions(ctx) {
    for (const name of [
        'exportRawData', 'exportFpyData', 'exportToExcel', 'exportAssemblyStats',
        'importDefectCsv', 'importFpyFile', 'parseSmtReportFile', 'parseSmtDefectFile', 'uploadDafFiles'
    ]) {
        const action = ctx[name];
        let waiting = false;
        ctx[name] = async (...args) => {
            if (sheetJsReady) return action(...args);
            const input = args[0]?.target;
            if (input?.files && !input.files.length) return;
            if (waiting) return;
            waiting = true;
            // 下載途中若切換工單、日期或頁面，避免將檔案套用到新的目標。
            let changed = false;
            const filters = {
                exportRawData: ctx.rawExportFilter, exportFpyData: ctx.fpyFilter,
                exportToExcel: ctx.statsFilter, exportAssemblyStats: ctx.assemblyStatsFilter
            };
            const stop = watch([
                ctx.currentLine, ctx.currentTab, ctx.dafProcess, ctx.smtUploadDate, ctx.smtUploadDraft,
                () => JSON.stringify(filters[name]?.value),
                () => ctx.report.value.currentId, () => ctx.report.value.wo_id, () => ctx.report.value.date
            ], () => { changed = true; }, { flush: 'sync' });
            try {
                if (!sheetJsRequest) ctx.toast('正在載入 Excel 套件…', 'info');
                const files = input?.files;
                await loadSheetJs();
                if (changed || (files && (!input.isConnected || files !== input.files))) {
                    throw new Error('操作目標已變更，請重新操作');
                }
            } catch (error) {
                if (input?.files) input.value = '';
                ctx.toast(error.message, 'error');
                return;
            } finally {
                stop();
                waiting = false;
            }
            return action(...args);
        };
    }
}

const app = createApp({
    setup() {
        const ctx = {};
        ctx.authUser = window.DashboardAuth.user;
        ctx.accessManagerOpen = ref(false);
        ctx.logoutUser = window.DashboardAuth.logout;
        [SMT.core, SMT.orders, SMT.report, SMT.reportUpload, SMT.assembly, SMT.daf, SMT.fpy, SMT.ooc, SMT.dashboard, SMT.stats, SMT.equipment, SMT.settings]
            .forEach(mod => Object.assign(ctx, mod(ctx)));

        bindSpreadsheetActions(ctx);

        onMounted(async () => {
            ctx.loading.value = true;
            try {
                ctx.loadFpyTargets();
                const isSmt = ctx.currentLine.value === 'SMT';
                const isAutoTester = ctx.currentLine.value === 'AUTO_TESTER';
                if (isAutoTester) {
                    // 此站使用獨立摘要 RPC；啟動時不得預載 SMT、Mylar 或五站資料。
                    ctx.data.value = { workOrders: [], models: [], defectTypes: [], defectLocations: [], machines: [], oocCauses: [] };
                } else {
                    // 首屏只等待基本設定與畫面資料；歷史資料在背景同步，避免資料量拖住整個頁面。
                    const tasks = [
                        ctx.loadBaseData(),
                        ctx.loadAssemblyData({ background: true }),
                        ctx.loadDafData({ background: true })
                    ];
                    await Promise.all(tasks);
                    const refreshed = await ctx.refreshDashboard();
                    ctx.renderAssemblyReportChart();
                    ctx.renderAssemblyStatsCharts();
                    if (refreshed !== false) await ctx.initDashboardCharts();
                    if (isSmt) {
                        // 這些資料只在切到對應功能時使用，不阻塞首頁顯示。
                        Promise.allSettled([
                            ctx.loadHistory(), ctx.loadFpyHistory(), ctx.loadOocHistory(), ctx.loadEqData(),
                            ctx.loadFeeders(), ctx.loadNozzleLogs()
                        ]).catch(error => console.warn('SMT 背景資料同步失敗', error));
                    }
                }
                const today = window.getTaiwanDate();
                ctx.rawExportFilter.value.end = today;
                ctx.fpyFilter.value.end = today;
                const sevenDaysAgo = window.shiftDateByDays(today, -7);
                ctx.rawExportFilter.value.start = sevenDaysAgo;
                ctx.fpyFilter.value.start = sevenDaysAgo;
            } finally {
                ctx.loading.value = false;
            }
        });

        return ctx;
    }
});

// 共用排行清單元件：items = [{ key, qty, ratio }]
app.component('break-list', {
    props: { items: { type: Array, default: () => [] }, clickable: Boolean, keyWidth: { type: String, default: '96px' } },
    emits: ['pick'],
    template: `
    <div class="space-y-0.5">
        <component :is="clickable ? 'button' : 'div'" v-for="(it, idx) in items" :key="it.key"
             @click="clickable && $emit('pick', it.key)"
             class="break-row" :class="{ 'is-clickable': clickable, 'is-top': idx < 3 }"
             :title="clickable ? it.key + ' — 點擊繼續鑽取' : it.key">
            <span class="break-rank">{{ idx + 1 }}</span>
            <span class="break-key" :style="{minWidth: keyWidth}">{{ it.key }}</span>
            <span class="flex-1 min-w-[24px]"><span class="meter"><span class="meter-fill bg-red" :style="{width: (it.qty / items[0].qty * 100) + '%'}"></span></span></span>
            <span class="break-qty">{{ it.qty }} <span>({{ it.ratio }}%)</span></span>
        </component>
        <div v-if="!items || items.length === 0" class="empty-state" style="padding:16px 8px"><i class="fas fa-inbox"></i><div class="hint">無資料</div></div>
    </div>`
});

// Only the work-order controls on the Statistics page use this picker.
app.component('stats-order-search', {
    props: { id: { type: String, required: true }, modelValue: { type: String, required: true }, orders: { type: Array, required: true } },
    emits: ['update:modelValue'],
    setup(props, { emit }) {
        const label = () => props.modelValue === 'all' ? '' : props.modelValue;
        const draft = ref(label());
        const open = ref(false);
        const active = ref(-1);
        const normalize = value => String(value ?? '').trim().toLowerCase();
        const matches = computed(() => props.orders.filter(order => order && normalize(order).includes(normalize(draft.value))));
        watch(() => props.modelValue, () => { draft.value = label(); active.value = -1; });
        const close = () => { open.value = false; draft.value = label(); active.value = -1; };
        const choose = order => {
            emit('update:modelValue', order);
            draft.value = order === 'all' ? '' : order;
            open.value = false;
            active.value = -1;
        };
        const onFocusOut = event => {
            if (event.currentTarget.contains(event.relatedTarget) || !open.value) return;
            const query = normalize(draft.value);
            const exact = query && matches.value.find(order => normalize(order) === query);
            if (exact) choose(exact);
            else close();
        };
        const onInput = event => { draft.value = event.target.value; open.value = true; active.value = -1; };
        const onKey = event => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape' && open.value) {
                event.preventDefault();
                close();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                open.value = true;
                const last = matches.value.length - 1;
                if (last < 0) return;
                active.value = event.key === 'ArrowDown' ? Math.min(active.value + 1, last) : active.value < 0 ? last : Math.max(0, active.value - 1);
                const optionId = props.id + '-option-' + active.value;
                nextTick(() => document.getElementById(optionId)?.scrollIntoView({ block: 'nearest' }));
            } else if (event.key === 'Enter' && open.value) {
                event.preventDefault();
                const query = normalize(draft.value);
                const exact = matches.value.find(order => normalize(order) === query);
                if (active.value >= 0 && matches.value[active.value]) choose(matches.value[active.value]);
                else if (!query) choose('all');
                else if (exact) choose(exact);
                else if (matches.value.length === 1) choose(matches.value[0]);
            }
        };
        return { draft, open, active, matches, choose, onInput, onFocusOut, onKey };
    },
    template: `
    <div class="relative" @focusout="onFocusOut">
        <label :for="id" class="block text-xs font-bold text-gray-400 mb-1">工單</label>
        <div class="flex gap-1">
            <input :id="id" type="text" role="combobox" aria-autocomplete="list" :aria-expanded="open"
                   :aria-controls="open ? id + '-options' : undefined" :aria-activedescendant="open && matches[active] ? id + '-option-' + active : undefined"
                   :value="draft" autocomplete="off" autocapitalize="off" spellcheck="false"
                   placeholder="輸入工單號碼（全部）" class="min-w-0 flex-1 border border-gray-200 p-2 rounded-lg text-sm bg-white"
                   @focus="open = true; $event.target.select()" @input="onInput" @keydown="onKey">
            <button v-if="modelValue !== 'all' || draft" type="button" aria-label="清除工單篩選" title="清除工單篩選"
                    class="shrink-0 rounded-lg px-3 text-sm text-gray-500 hover:bg-gray-100" @click="choose('all')">×</button>
        </div>
        <div v-if="open" class="absolute z-20 mt-1 w-full rounded-lg border border-gray-200 bg-white shadow-lg">
            <ul :id="id + '-options'" role="listbox" aria-label="符合的工單" class="max-h-56 overflow-y-auto overscroll-contain py-1">
                <li v-for="(order, index) in matches" :key="order" :id="id + '-option-' + index" role="option"
                    :aria-selected="index === active" :class="{ 'bg-blue-50 text-blue-700': index === active }"
                    class="cursor-pointer break-all px-3 py-2 text-sm hover:bg-blue-50" @mousedown.prevent @click="choose(order)">{{ order }}</li>
            </ul>
            <p v-if="!matches.length" class="px-3 py-2 text-sm text-gray-500" role="status">找不到符合的工單</p>
        </div>
    </div>`
});

app.component('account-manager', window.DashboardAuth.accountComponent);
app.component('auto-tester-panel', SMT.AutoTesterPanel);
window.DashboardAuth.mountLogin(() => app.mount('#app'));
