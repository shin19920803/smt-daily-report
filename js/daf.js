window.SMT = window.SMT || {};

const splitDafDateRange = (start, end, chunkDays = 7) => {
    if (!start || !end) return [{ start, end }];
    const first = new Date(`${start}T00:00:00Z`);
    const last = new Date(`${end}T00:00:00Z`);
    if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime()) || first > last) return [{ start, end }];
    const ranges = [];
    for (let cursor = first; cursor <= last;) {
        const chunkEnd = new Date(cursor);
        chunkEnd.setUTCDate(chunkEnd.getUTCDate() + Math.max(1, chunkDays) - 1);
        if (chunkEnd > last) chunkEnd.setTime(last.getTime());
        ranges.push({ start: cursor.toISOString().slice(0, 10), end: chunkEnd.toISOString().slice(0, 10) });
        cursor = new Date(chunkEnd);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return ranges;
};

const mergeDafDateSegmentRows = segments => {
    const batches = new Map();
    for (const { range, rows = [] } of segments) {
        for (const row of rows) {
            const key = String(row.id || `${row.line || ''}|${row.file_name || ''}`);
            const records = (Array.isArray(row.records) ? row.records : []).filter(record =>
                record?.date && (!range.start || record.date >= range.start) && (!range.end || record.date <= range.end)
            );
            const previous = batches.get(key);
            if (previous) previous.records.push(...records);
            else batches.set(key, { ...row, records });
        }
    }
    return [...batches.values()];
};

// DAF／FT1／FT2／組裝檔案統計：新上傳格式統一使用 B／D／E／F／H／I；舊批次保留原本的 C／E／F／G／I／J 解析結果。
SMT.daf = function (ctx) {
    const { toast, loading, currentLine, currentLineMeta, currentTab, data, loadBaseData } = ctx;
    const REMOTE_TABLE = 'daf_log_batches';
    const MODEL_MATCH_RULES_TABLE = 'daf_model_match_rules';
    const LEGACY_NAMESPACE = String.fromCharCode(107, 111, 121, 97);
    const SHARED_STATS_STATE_ID = '__shared_production_daf_stats_state_v1__';
    const LEGACY_SHARED_STATS_STATE_ID = `__${LEGACY_NAMESPACE}_shared_daf_stats_state_v1__`;
    const LEGACY_SHARED_STATS_KIND = `${LEGACY_NAMESPACE}-shared-daf-stats-v1`;
    const LEGACY_STATS_SNAPSHOT_V1_KIND = `${LEGACY_NAMESPACE}-daf-stats-snapshot-v1`;
    const LEGACY_STATS_SNAPSHOT_V2_KIND = `${LEGACY_NAMESPACE}-daf-stats-snapshot-v2-weighted`;
    const isWeightedStatsSnapshot = kind => ['production-daf-stats-snapshot-v2-weighted', LEGACY_STATS_SNAPSHOT_V2_KIND].includes(kind);
    const SHARED_STATS_STATE_LINE = '__STATS_STATE__';
    const REMOTE_SUMMARY_COLUMNS = 'id,line,file_name,uploaded_at,model_name,product_code,work_order,report_date,date_start,date_end,input_count,good_count,fail_count,yield_rate,defect_rate,unknown_status_count,unknown_status_text,row_count,raw_column_count';
    const REMOTE_DETAIL_COLUMNS = `${REMOTE_SUMMARY_COLUMNS},records`;
    const REMOTE_VERSION_COLUMNS = 'id,line,file_name,uploaded_at,model_name,product_code,work_order,report_date,date_start,date_end,row_count,raw_column_count,input_count,good_count,fail_count,yield_rate,defect_rate,unknown_status_count,unknown_status_text';
    const DAF_REMOTE_REQUEST_TIMEOUT_MS = 20000;
    const DAF_IMPORT_CHUNK_REQUEST_TIMEOUT_MS = 60000;
    const DAF_FINALIZE_REQUEST_TIMEOUT_MS = 58000;
    const DAF_CACHE_REQUEST_TIMEOUT_MS = 25000;
    const DAF_ATOMIC_REPLACE_MAX_ROWS = 3000;
    const DAF_IMPORT_CHUNK_MAX_ROWS = 500;
    const DAF_IMPORT_CHUNK_MAX_BYTES = 512 * 1024;
    const withDafRequestTimeout = (request, label, timeoutMs = DAF_REMOTE_REQUEST_TIMEOUT_MS) => new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error(`${label}逾時`));
        }, timeoutMs);
        Promise.resolve(request).then(value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        }).catch(error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
    });
    // 非 SMT 站別共用機種對應；保留舊鍵讀取，避免既有使用者的對應遺失。
    const MODEL_MAPPING_STORAGE_KEY = 'production_non_smt_model_mappings_v1';
    const LEGACY_MODEL_MAPPING_STORAGE_KEYS = [
        'production_daf_model_mappings_v1',
        'production_ft1_model_mappings_v1',
        'production_ft2_model_mappings_v1',
        'production_assembly_model_mappings_v1',
        'production_lighting_model_mappings_v1'
    ];
    const LEGACY_COLUMNS = Object.freeze({ workOrder: 2, productCode: 4, dedupKey: 5, date: 6, defect: 8, status: 9, minColumns: 10 });
    const CURRENT_COLUMNS = Object.freeze({ process: 0, workOrder: 1, productCode: 3, dedupKey: 4, date: 5, machineOperator: 6, defect: 7, status: 8, minColumns: 9 });
    const DAF_MACHINE_LABELS = Object.freeze(['1號機', '2號機']);
    const DAF_MACHINE_UNKNOWN = '未分類機台';
    const DAF_MACHINE_REFERENCE_LINE = '__DAF_MACHINE_REFERENCE__';
    const DAF_MACHINE_REFERENCE_PREFIX = '__DAF_MACHINE_REF__';
    const DAF_MACHINE_REFERENCE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    const DAF_MACHINE_CLASSIFICATION_VERSION = 'aggregate-history-v1-ft1-machine-v3';
    const MODEL_MAPPING_REMOTE_LINE = '__PROCESS_MODEL_MAPPING__';
    const LEGACY_MODEL_MAPPING_REMOTE_LINE = `__${LEGACY_NAMESPACE.toUpperCase()}_MODEL_MAPPING__`;
    const MODEL_MAPPING_REMOTE_PREFIX = '__PROCESS_MODEL_MAPPING__';
    const CURRENT_SOURCE_FORMAT = 'current-v2';
    const LEGACY_SOURCE_FORMAT = 'legacy-v1';
    const TEST_PROCESS_OPTIONS = SMT.TEST_PROCESSES || [
        { id: 'DAF', label: 'DAF外觀檢查', shortLabel: 'DAF' },
        { id: 'FT1', label: '功能一測試', shortLabel: 'FT1' },
        { id: 'FT2', label: '功能二測試', shortLabel: 'FT2' },
        { id: 'LIGHTING', label: '外觀檢查點亮測試', shortLabel: '點亮測試' },
        { id: 'ASSEMBLY', label: '輝度機測試', shortLabel: '輝度機' }
    ];
    const TEST_PROCESS_IDS = TEST_PROCESS_OPTIONS.map(item => item.id);
    const TEST_PROCESS_STORAGE_KEY = 'production_test_process_v1';
    const readStoredTestProcess = () => {
        try {
            const saved = localStorage.getItem(TEST_PROCESS_STORAGE_KEY);
            if (TEST_PROCESS_IDS.includes(saved)) return saved;
            const legacyLine = localStorage.getItem(SMT.LINE_KEY);
            return TEST_PROCESS_IDS.includes(legacyLine) ? legacyLine : 'DAF';
        } catch (e) { return 'DAF'; }
    };
    const dafProcess = ref(readStoredTestProcess());
    const dafProcessMeta = computed(() => TEST_PROCESS_OPTIONS.find(item => item.id === dafProcess.value) || TEST_PROCESS_OPTIONS[0]);
    const isUnifiedTestLine = () => currentLine.value === 'TEST';
    const isDafLikeLine = () => isUnifiedTestLine() || TEST_PROCESS_IDS.includes(currentLine.value);
    const currentDafLine = () => isUnifiedTestLine() ? dafProcess.value : (isDafLikeLine() ? currentLine.value : 'DAF');
    const currentDafColumns = () => CURRENT_COLUMNS;
    const recordColumns = record => record?.sourceFormat === CURRENT_SOURCE_FORMAT || currentDafLine() === 'FT1' ? CURRENT_COLUMNS : LEGACY_COLUMNS;
    const currentDafMappingStorageKey = () => MODEL_MAPPING_STORAGE_KEY;
    const currentDafLabel = () => isUnifiedTestLine() ? dafProcessMeta.value.label : currentLineMeta.value.label;
    const processLabel = line => TEST_PROCESS_OPTIONS.find(item => item.id === line)?.label || line;
    const defaultDafDefect = processLine => processLine === 'FT2' ? '偵測失效' : '未填寫不良原因';
    const isMachineClassifiedProcess = processLine => processLine === 'DAF' || processLine === 'FT1';
    const detectDafMachine = value => {
        const operator = normalizeText(value).replace(/[^A-Z0-9]/g, '');
        if (operator.includes('176')) return '1號機';
        if (operator.includes('137')) return '2號機';
        return '';
    };
    const isDafMachineReference = value => normalizeText(value).replace(/\s+/g, '').includes('DAF熱壓投入');
    const dafMachineForRecord = record => record?.machine || DAF_MACHINE_UNKNOWN;
    const isDafMachineLabel = value => DAF_MACHINE_LABELS.includes(value);
    const dafMachineReferenceId = key => `${DAF_MACHINE_REFERENCE_PREFIX}${encodeURIComponent(key)}`;
    const toDafMachineReferenceRemote = reference => ({
        id: dafMachineReferenceId(reference.dedupKey), line: DAF_MACHINE_REFERENCE_LINE,
        file_name: 'DAF熱壓投入待比對資料', uploaded_at: reference.capturedAt,
        model_name: null, product_code: null, work_order: null, report_date: null,
        date_start: null, date_end: null, input_count: 0, good_count: 0, fail_count: 0,
        yield_rate: 0, defect_rate: 0, unknown_status_count: 0, unknown_status_text: null,
        row_count: 1, raw_column_count: 0, records: [reference]
    });
    const normalizeDafMachineReference = row => {
        const reference = Array.isArray(row?.records) ? row.records[0] : row?.records;
        const dedupKey = normalizeText(reference?.dedupKey);
        const machine = cleanText(reference?.machine);
        const capturedAt = reference?.capturedAt || row?.uploaded_at || '';
        const capturedTime = Date.parse(capturedAt);
        if (!dedupKey || !isDafMachineLabel(machine) || !Number.isFinite(capturedTime)) return null;
        return {
            id: row.id || dafMachineReferenceId(dedupKey), dedupKey, machine,
            capturedAt: new Date(capturedTime).toISOString(), sourceFile: cleanText(reference?.sourceFile || row?.file_name)
        };
    };
    const deleteDafMachineReferenceRows = async (ids, { onError } = {}) => {
        const uniqueIds = [...new Set((ids || []).filter(Boolean))].sort();
        for (let index = 0; index < uniqueIds.length; index += 100) {
            const chunk = uniqueIds.slice(index, index + 100);
            try {
                await runDafMachineReferenceWrite(signal => _supabase.from(REMOTE_TABLE).delete()
                    .eq('line', DAF_MACHINE_REFERENCE_LINE).in('id', chunk).abortSignal(signal), '清除已比對或到期的機台參照');
            } catch (error) { onError?.(error); return false; }
        }
        return true;
    };
    const loadDafMachineReferences = async () => {
        const rows = [];
        for (let offset = 0; ; offset += 1000) {
            const { data: page, error } = await _supabase.from(REMOTE_TABLE)
                .select('id,uploaded_at,file_name,records').eq('line', DAF_MACHINE_REFERENCE_LINE)
                .order('uploaded_at', { ascending: true }).range(offset, offset + 999);
            if (error) return { map: new Map(), error };
            rows.push(...(page || []));
            if (!page || page.length < 1000) break;
        }
        const machineReferences = new Map();
        const expiredIds = [];
        const expiresBefore = Date.now() - DAF_MACHINE_REFERENCE_TTL_MS;
        rows.forEach(row => {
            const reference = normalizeDafMachineReference(row);
            if (!reference) return;
            if (Date.parse(reference.capturedAt) <= expiresBefore) expiredIds.push(reference.id);
            else machineReferences.set(reference.dedupKey, reference);
        });
        if (expiredIds.length) await deleteDafMachineReferenceRows(expiredIds);
        dafMachineReferenceCache.clear();
        machineReferences.forEach((reference, key) => dafMachineReferenceCache.set(key, reference));
        return { map: dafMachineReferenceCache, error: null };
    };
    const persistDafMachineReferences = async ({ references = [], matchedKeys = [], storedMap = new Map(), onError } = {}) => {
        const matched = new Set(matchedKeys || []);
        const matchedIds = [...matched].map(key => storedMap.get(key)?.id).filter(Boolean);
        // 每台電腦依相同鍵順序取得列鎖；相同鍵只送最後一筆，避免批內重複 upsert。
        const referencesToStore = [...new Map((references || [])
            .filter(reference => isDafMachineLabel(reference.machine) && !matched.has(reference.dedupKey))
            .map(reference => [reference.dedupKey, reference])).values()]
            .sort((a, b) => a.dedupKey < b.dedupKey ? -1 : a.dedupKey > b.dedupKey ? 1 : 0);
        if (referencesToStore.length) {
            for (let offset = 0; offset < referencesToStore.length; offset += 100) {
                const rows = referencesToStore.slice(offset, offset + 100).map(toDafMachineReferenceRemote);
                try {
                    await runDafMachineReferenceWrite(signal => _supabase.from(REMOTE_TABLE)
                        .upsert(rows, { onConflict: 'id' }).abortSignal(signal), '保存待比對機台參照');
                } catch (error) { onError?.(error); return false; }
            }
            referencesToStore.forEach(reference => storedMap.set(reference.dedupKey, { ...reference, id: dafMachineReferenceId(reference.dedupKey) }));
            if (await isDafStagedImportReady()) {
                const error = await updateDafStagedMachineLabels(referencesToStore.map(reference => ({ dedup_key: reference.dedupKey, machine: reference.machine })));
                if (error) { onError?.(error); return false; }
            }
        }
        if (matchedIds.length && !(await deleteDafMachineReferenceRows(matchedIds, { onError }))) {
            if (storedMap !== dafMachineReferenceCache) {
                dafMachineReferenceCache.clear();
                storedMap.forEach((reference, key) => dafMachineReferenceCache.set(key, reference));
            }
            return false;
        }
        matched.forEach(key => storedMap.delete(key));
        if (storedMap !== dafMachineReferenceCache) {
            dafMachineReferenceCache.clear();
            storedMap.forEach((reference, key) => dafMachineReferenceCache.set(key, reference));
        }
        return true;
    };
    const TEST_PROCESS_ALIASES = Object.freeze({
        DAF: 'DAF', 'DAF外觀檢查': 'DAF',
        FT1: 'FT1', '功能一測試': 'FT1',
        FT2: 'FT2', '功能二測試': 'FT2',
        LIGHTING: 'LIGHTING', '點亮測試': 'LIGHTING', '外觀檢查點亮測試': 'LIGHTING',
        ASSEMBLY: 'ASSEMBLY', '輝度機': 'ASSEMBLY', '輝度機測試': 'ASSEMBLY'
    });
    const detectTestProcess = value => {
        const text = normalizeText(value).replace(/\s+/g, '');
        return text ? TEST_PROCESS_ALIASES[text] || null : null;
    };
    const setDafProcess = line => {
        if (!TEST_PROCESS_IDS.includes(line)) return;
        dafProcess.value = line;
        dafStatsResult.value = dafStatsResults.value[line] || null;
        try { localStorage.setItem(TEST_PROCESS_STORAGE_KEY, line); } catch (e) {}
        closeDafDefectDetail();
        closeDafModelStatsDetail();
        closeDafWorkOrderStatsDetail();
        closeDafOutputDetail();
        if (ctx.refreshDashboard) {
            const refresh = () => Promise.resolve(ctx.refreshDashboard()).then(() => currentTab.value === 'dashboard' && ctx.initDashboardCharts?.());
            if (isUnifiedTestLine() && ctx.loadDafData) Promise.resolve(ctx.loadDafData({ background: true })).then(refresh);
            else if (currentTab.value === 'dashboard') refresh();
        }
    };

    const MODEL_MAPPING = {
        'FP-D01607MB11': 'TK14-Goodix',
        'FP-D01809MB11': 'TK16-Goodix',
        'FP-D01630MB11': 'TK14-Synaptics',
        'FP-D01831MB11': 'TK16-Synaptics',
        'FP-D01608MB12': 'TK14-Goodix',
        'FP-D01631MB12': 'TK14-Synaptics',
        'FP-D01609MB11': 'TK13-Goodix',
        'FP-D01632MB11': 'TK13-Synaptics',
        'MS3633-T07': 'HP-C-Deck',
        'FP-D01614MB11': 'CY26-14-GOODIX',
        'FP-D01614MB12': 'CY26-14-GOODIX',
        'FP-D01634MB11': 'CY26-14-SYNAPTICS',
        'FP-D01634MB12': 'CY26-14-SYNAPTICS',
        'FP-D01810MB11': 'CY26-16-GOODIX',
        'FP-D01810MB12': 'CY26-16-GOODIX',
        'FP-D01820MB11': 'CY26-16-SYNAPTICS',
        'FP-D01820MB12': 'CY26-16-SYNAPTICS',
        'FP-D01304BE11': 'B24-GOODIX',
        'FP-D01321BE11': 'B24-ELAN',
        'FP-D01524BK11': 'B27-ELAN'
    };

    const dafBatches = ref([]);
    // 儀表板只使用 Supabase 摘要；完整 records 僅在統計／明細明確載入時放入 dafBatches。
    const dafSummaryBatches = ref([]);
    const dafDefectFilterByLine = ref(Object.fromEntries(TEST_PROCESS_IDS.map(line => [line, 'all'])));
    const dafStatsFilter = ref({ start: '', end: '', model: 'all', workOrder: 'all', defectName: dafDefectFilterByLine.value[dafProcess.value] || 'all' });
    const DAF_STATS_STATE_KEY = 'production_test_stats_state_v1';
    const dafStatsResult = ref(null);
    const dafStatsResults = ref({});
    const dafHistoricalDefectOptionsByLine = ref({});
    const dafHistoricalDefectOptionStateByLine = ref({});
    const dafHistoricalDefectOptions = computed(() => dafHistoricalDefectOptionsByLine.value[currentDafLine()] || []);
    const dafHistoricalDefectOptionsLoading = computed(() => Boolean(dafHistoricalDefectOptionStateByLine.value[currentDafLine()]?.loading));
    const dafHistoricalDefectOptionsReady = computed(() => Boolean(dafHistoricalDefectOptionStateByLine.value[currentDafLine()]?.ready));
    const dafHistoricalDefectOptionsError = computed(() => dafHistoricalDefectOptionStateByLine.value[currentDafLine()]?.error || '');
    const dafHistoricalDefectOptionPromises = new Map();
    const loadDafHistoricalDefectOptions = async (line = currentDafLine(), { force = false } = {}) => {
        if (!TEST_PROCESS_IDS.includes(line)) return;
        if (dafHistoricalDefectOptionPromises.has(line)) return dafHistoricalDefectOptionPromises.get(line);
        dafHistoricalDefectOptionStateByLine.value = {
            ...dafHistoricalDefectOptionStateByLine.value,
            [line]: { ...(dafHistoricalDefectOptionStateByLine.value[line] || {}), loading: true, error: '' }
        };
        const request = (async () => {
            try {
                let rows;
                if (window.fetchCachedJson) {
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), 15000);
                    try {
                        rows = await window.fetchCachedJson(`/api/stats-defect-options?line=${encodeURIComponent(line)}`, { force, signal: controller.signal });
                    } catch (cacheError) {
                        if (/HTTP\s+(401|403)\b/.test(String(cacheError?.message || ''))) throw cacheError;
                        if (typeof window.DashboardAuth?.readStatsDefectOptions !== 'function') throw cacheError;
                        rows = await window.DashboardAuth.readStatsDefectOptions(line);
                    } finally {
                        clearTimeout(timeout);
                    }
                    if (rows == null && typeof window.DashboardAuth?.readStatsDefectOptions === 'function') {
                        rows = await window.DashboardAuth.readStatsDefectOptions(line);
                    }
                } else if (typeof window.DashboardAuth?.readStatsDefectOptions === 'function') {
                    rows = await window.DashboardAuth.readStatsDefectOptions(line);
                } else {
                    throw Object.assign(new Error('登入資料庫連線尚未就緒'), { code: 'AUTH_CLIENT_UNAVAILABLE' });
                }
                if (!Array.isArray(rows)) throw new Error('回傳格式無效');
                const options = [...new Set(rows.map(row => String(row?.name || '').trim()).filter(Boolean))]
                    .sort((a, b) => a.localeCompare(b, 'zh-Hant'));
                dafHistoricalDefectOptionsByLine.value = { ...dafHistoricalDefectOptionsByLine.value, [line]: options };
                dafHistoricalDefectOptionStateByLine.value = {
                    ...dafHistoricalDefectOptionStateByLine.value,
                    [line]: { loading: false, ready: true, error: '' }
                };
                if (currentDafLine() === line && dafStatsFilter.value.defectName !== 'all' && !options.includes(dafStatsFilter.value.defectName)) {
                    dafStatsFilter.value.defectName = 'all';
                }
            } catch (error) {
                const code = String(error?.code || (error?.status ? `HTTP_${error.status}` : '')).replace(/[^A-Z0-9_-]/gi, '').slice(0, 32);
                const prior = dafHistoricalDefectOptionStateByLine.value[line] || {};
                const message = code === '57014'
                    ? '資料庫查詢逾時'
                    : code === 'HTTP_401' || code === 'HTTP_403'
                        ? '登入驗證未通過'
                        : code === 'AUTH_CLIENT_UNAVAILABLE'
                            ? '登入連線尚未就緒'
                            : '暫時無法連線';
                dafHistoricalDefectOptionStateByLine.value = {
                    ...dafHistoricalDefectOptionStateByLine.value,
                    [line]: { ...prior, loading: false, ready: Boolean(prior.ready), error: `${message}${code ? `（${code}）` : ''}；可按「重試清單」` }
                };
                console.warn(`${processLabel(line)} 歷史不良現象載入失敗`, code || 'UNKNOWN');
            } finally {
                dafHistoricalDefectOptionPromises.delete(line);
            }
        })();
        dafHistoricalDefectOptionPromises.set(line, request);
        return request;
    };
    const filterDafDefectRows = (rows, selected) => selected === 'all' ? (rows || []) : (rows || []).filter(row => row.name === selected);
    const dafStatsDisplayResult = computed(() => {
        const result = dafStatsResult.value;
        const selected = dafStatsFilter.value.defectName || 'all';
        if (!result || selected === 'all') return result;
        const byType = filterDafDefectRows(result.byType, selected);
        const byModel = (result.byModel || []).map(row => ({ ...row, byType: filterDafDefectRows(row.byType, selected) }));
        const byWorkOrder = (result.byWorkOrder || []).map(row => ({ ...row, byType: filterDafDefectRows(row.byType, selected) }));
        const daily = (result.daily || []).map(day => ({
            ...day,
            byType: Object.fromEntries(Object.entries(day.byType || {}).filter(([name]) => name === selected))
        }));
        return { ...result, byType, byModel, byWorkOrder, daily, topTypeNames: byType.slice(0, 5).map(row => row.name) };
    });
    // 已載入的大日期區間可涵蓋較小區間；切換日期或製程時直接重算，不重抓明細。
    const dafStatsRangeCache = new Map();
    const dafStatsLoading = ref(false);
    const dafStatsLoadingMessage = ref('目前製程統計資料載入中，完成後才可切換製程…');
    const markDafStatsResult = result => Vue.markRaw ? Vue.markRaw(result) : result;
    let dafStatsLoadingCount = 0;
    let dafSharedStatsUpdatedAt = '';
    let dafSharedStatsActiveLine = '';
    let dafSharedStatsLoadPromise = null;
    let dafSharedStatsForceQueued = false;
    let dafSharedStatsQueuedApplyFilter = true;
    let dafSharedStatsSnapshot = null;
    let applyingDafSharedStats = false;
    let dafStatsInteractionVersion = 0;
    let dafStatsCalculationPromise = null;
    let dafStatsCalculationQueued = null;
    let dafStatsSharedSavePromise = null;
    let dafRemoteVersions = null;
    let dafRemoteVersionsLoadedAt = 0;
    const dafRemoteReady = ref(false);
    const dafRemoteChecking = ref(false);
    const dafRemoteError = ref('');
    const dafLastUpload = ref(null);
    const dafUploadSummary = ref({ files: 0, rows: 0, duplicates: 0, referenceRows: 0, failed: [], failureDetails: [] });
    const dafUploadProgress = ref({ visible: false, fileName: '', stage: '', completed: 0, total: 0, percent: 0 });
    const dafUploadErrorDetail = ref({ show: false, items: [] });
    const dafModelMappings = ref({});
    const dafModelMatchRules = ref([]);
    const dafUnknownModelModal = ref({ show: false, fileName: '', items: [], currentIndex: 0, selectedModel: '', newModel: '', matchText: '' });
    const pendingDafUpload = ref(null);
    const dafDefectDetail = ref({ show: false, name: '', qty: 0, byModel: [], byWorkOrder: [], byMachine: [], dailyTrend: [] });
    const dafModelDetail = ref({ show: false, name: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byMachine: [] });
    const dafWorkOrderDetail = ref({ show: false, workOrder: '', model: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byModel: [], byMachine: [] });
    const dafOutputDetail = ref({ show: false, title: '', subtitle: '', result: null });
    const dafMachineReferenceCache = new Map();
    let dafStagedImportAvailability = null;
    let dafStagedImportAvailabilityPromise = null;
    const dafQuickMode = ref(null);
    const dafQuickOffset = ref(0);
    let applyingDafQuick = false;
    const readDafStatsState = () => {
        try {
            const parsed = JSON.parse(localStorage.getItem(DAF_STATS_STATE_KEY) || '{}');
            if (parsed && typeof parsed === 'object' && ('start' in parsed || 'end' in parsed)) return parsed;
            if (parsed && typeof parsed === 'object') return parsed[dafProcess.value] || Object.values(parsed).find(item => item && typeof item === 'object') || {};
            return {};
        } catch (e) { return {}; }
    };
    const dafStatsState = readDafStatsState();
    if (dafStatsState.defectByLine && typeof dafStatsState.defectByLine === 'object') {
        dafDefectFilterByLine.value = { ...dafDefectFilterByLine.value, ...dafStatsState.defectByLine };
    } else if (dafStatsState.defectName) {
        dafDefectFilterByLine.value = { ...dafDefectFilterByLine.value, [dafProcess.value]: dafStatsState.defectName };
    }
    const getYesterday = () => {
        return window.shiftDateByDays(window.getTaiwanDate(), -1);
    };
    const saveDafStatsState = () => {
        dafDefectFilterByLine.value = { ...dafDefectFilterByLine.value, [currentDafLine()]: dafStatsFilter.value.defectName || 'all' };
        Object.assign(dafStatsState, { start: dafStatsFilter.value.start || '', end: dafStatsFilter.value.end || '', quickMode: dafQuickMode.value || null, quickOffset: Number(dafQuickOffset.value) || 0, defectByLine: dafDefectFilterByLine.value });
        try { localStorage.setItem(DAF_STATS_STATE_KEY, JSON.stringify(dafStatsState)); } catch (e) {}
    };
    const restoreDafStatsState = () => {
        const yesterday = getYesterday();
        dafStatsFilter.value = { start: dafStatsState.start || yesterday, end: dafStatsState.end || yesterday, model: 'all', workOrder: 'all', defectName: dafDefectFilterByLine.value[currentDafLine()] || 'all' };
        dafQuickMode.value = ['day', 'week', 'month'].includes(dafStatsState.quickMode) ? dafStatsState.quickMode : 'day';
        dafQuickOffset.value = Number.isFinite(Number(dafStatsState.quickOffset)) ? Number(dafStatsState.quickOffset) : -1;
    };
    restoreDafStatsState();

    const cleanText = (value) => {
        if (value === null || value === undefined) return '';
        if (typeof value === 'number' && Number.isNaN(value)) return '';
        return String(value).replace(/\u00a0/g, ' ').replace(/[\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
    };
    const normalizeText = (value) => cleanText(value).toUpperCase();
    const normalizeModelName = value => normalizeText(value) || '未識別機種';
    const normalizeDafProductCode = value => SMT_DAF_UPLOAD_UTILS.normalizeProductCode(value);
    const normalizeDafProductIdentity = value => {
        const exact = normalizeDafProductCode(value);
        if (exact) return exact;
        const text = SMT_DAF_UPLOAD_UTILS.normalizeMatchText(value);
        if (!text || /FP-[A-Z0-9]+/.test(text)) return '';
        return text;
    };
    const readModelMappings = () => {
        const entries = [];
        [currentDafMappingStorageKey(), ...LEGACY_MODEL_MAPPING_STORAGE_KEYS].forEach(key => {
            try {
                const parsed = JSON.parse(localStorage.getItem(key) || '{}');
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
                entries.push(...Object.entries(parsed));
            } catch (e) {}
        });
        return SMT_DAF_UPLOAD_UTILS.normalizeModelMappings(entries);
    };
    const persistModelMappings = () => {
        try {
            const normalized = SMT_DAF_UPLOAD_UTILS.normalizeModelMappings(Object.entries(dafModelMappings.value));
            dafModelMappings.value = normalized;
            localStorage.setItem(currentDafMappingStorageKey(), JSON.stringify(normalized));
            LEGACY_MODEL_MAPPING_STORAGE_KEYS.forEach(key => {
                if (key !== currentDafMappingStorageKey()) localStorage.removeItem(key);
            });
        } catch (e) {}
    };
    const modelMappingRemoteId = code => `${MODEL_MAPPING_REMOTE_PREFIX}${encodeURIComponent(normalizeDafProductCode(code))}`;
    const modelMappingRemoteRow = (code, model) => {
        const normalizedCode = normalizeDafProductCode(code);
        const normalizedModel = SMT_DAF_UPLOAD_UTILS.MODEL_CODE_OVERRIDES[normalizedCode] || normalizeModelName(model);
        return {
            id: modelMappingRemoteId(normalizedCode), line: MODEL_MAPPING_REMOTE_LINE,
            file_name: '非 SMT 製程機種對應記憶', uploaded_at: new Date().toISOString(),
            model_name: normalizedModel, product_code: normalizedCode, work_order: null,
            report_date: null, date_start: null, date_end: null, input_count: 0,
            good_count: 0, fail_count: 0, yield_rate: 0, defect_rate: 0,
            unknown_status_count: 0, unknown_status_text: null, row_count: 1,
            raw_column_count: 0, records: [{ productCode: normalizedCode, model: normalizedModel }]
        };
    };
    const saveRemoteModelMapping = async (code, model) => {
        const normalizedCode = normalizeDafProductCode(code);
        const normalizedModel = normalizeModelName(model);
        if (!normalizedCode || normalizedModel === '未識別機種' || !_supabase) return false;
        const { data, error } = await _supabase.from(REMOTE_TABLE)
            .upsert(modelMappingRemoteRow(normalizedCode, normalizedModel), { onConflict: 'id' })
            .select('id').maybeSingle();
        if (error || data?.id !== modelMappingRemoteId(normalizedCode)) {
            console.warn('機種對應記憶寫入 Supabase 失敗', error || '未確認寫入');
            return false;
        }
        return true;
    };
    const dafModelMatchRuleId = (matchText, matchType) => `DAF_MODEL_RULE_${matchType}_${encodeURIComponent(SMT_DAF_UPLOAD_UTILS.normalizeMatchText(matchText))}`;
    const saveDafModelMatchRule = async (matchText, model, matchType) => {
        const normalizedText = SMT_DAF_UPLOAD_UTILS.normalizeMatchText(matchText);
        const normalizedModel = normalizeModelName(model);
        if (!normalizedText || normalizedModel === '未識別機種' || !['exact', 'contains'].includes(matchType) || !_supabase) return false;
        const id = dafModelMatchRuleId(normalizedText, matchType);
        const { data, error } = await _supabase.from(MODEL_MATCH_RULES_TABLE).upsert({
            id, match_type: matchType, match_text: normalizedText, model_name: normalizedModel,
            updated_at: new Date().toISOString()
        }, { onConflict: 'id' }).select('id,match_text,match_type,model_name').maybeSingle();
        if (error || data?.id !== id) {
            console.warn('產品代號辨識規則寫入 Supabase 失敗', error || '未確認寫入');
            return false;
        }
        dafModelMatchRules.value = SMT_DAF_UPLOAD_UTILS.normalizeModelMatchRules([
            ...(dafModelMatchRules.value || []).filter(rule => rule.id !== id), data
        ]);
        return true;
    };
    const loadRemoteModelMappings = async () => {
        if (!_supabase) return false;
        const rows = [];
        for (let offset = 0; ; offset += 1000) {
            const { data: page, error } = await _supabase.from(REMOTE_TABLE)
                .select('id,product_code,model_name,records')
                .in('line', [MODEL_MAPPING_REMOTE_LINE, LEGACY_MODEL_MAPPING_REMOTE_LINE])
                .order('uploaded_at', { ascending: false })
                .range(offset, offset + 999);
            if (error) {
                console.warn('機種對應記憶讀取 Supabase 失敗', error);
                return false;
            }
            rows.push(...(page || []));
            if (!page || page.length < 1000) break;
        }
        const remoteMappings = SMT_DAF_UPLOAD_UTILS.normalizeModelMappings(rows.map(row => {
            const record = Array.isArray(row.records) ? row.records[0] : row.records;
            return [row.product_code || record?.productCode, row.model_name || record?.model];
        }));
        const { data: ruleRows, error: ruleError } = await _supabase.from(MODEL_MATCH_RULES_TABLE)
            .select('id,match_text,match_type,model_name,updated_at').order('updated_at', { ascending: false });
        if (ruleError) {
            console.warn('產品代號辨識規則讀取 Supabase 失敗', ruleError);
            return false;
        }
        dafModelMatchRules.value = SMT_DAF_UPLOAD_UTILS.normalizeModelMatchRules(ruleRows || []);
        const localMappings = readModelMappings();
        const merged = { ...localMappings, ...remoteMappings };
        dafModelMappings.value = merged;
        persistModelMappings();
        const remoteCodes = new Set(Object.keys(remoteMappings));
        await Promise.all(Object.entries(localMappings)
            .filter(([code, model]) => !remoteCodes.has(code))
            .map(([code, model]) => saveRemoteModelMapping(code, model)));
        return true;
    };
    let dafModelMappingsReadyPromise = null;
    const ensureDafModelMappingsReady = () => {
        if (!dafModelMappingsReadyPromise) {
            dafModelMappingsReadyPromise = loadRemoteModelMappings().then(ready => {
                if (!ready) dafModelMappingsReadyPromise = null;
                return ready;
            }).catch(error => {
                dafModelMappingsReadyPromise = null;
                console.warn('機種對應記憶初始化失敗，沿用本機既有設定', error);
                return false;
            });
        }
        return dafModelMappingsReadyPromise;
    };
    const learnModelMappings = (batches) => {
        let changed = false;
        (batches || []).forEach(batch => (batch.records || []).forEach(record => {
            const code = normalizeDafProductCode(record.productCode);
            const model = normalizeModelName(record.model);
            if (code && model && model !== '未識別機種' && !dafModelMappings.value[code]) {
                dafModelMappings.value[code] = model;
                changed = true;
            }
        }));
        if (changed) persistModelMappings();
    };
    const safeFilename = (value, fallback = '未填寫') => {
        const text = cleanText(value).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^[._ ]+|[._ ]+$/g, '');
        return text || fallback;
    };
    const fmtDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const fmtDateTime = (date) => `${fmtDate(date)} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
    const validDate = (date) => date instanceof Date && !Number.isNaN(date.getTime());

    const displayCell = (value) => value instanceof Date && validDate(value) ? fmtDateTime(value) : cleanText(value);
    const excelDate = (value) => {
        if (typeof value !== 'number' || !window.XLSX?.SSF?.parse_date_code) return null;
        const parts = XLSX.SSF.parse_date_code(value);
        if (!parts || !parts.y || !parts.m || !parts.d) return null;
        return new Date(parts.y, parts.m - 1, parts.d, parts.H || 0, parts.M || 0, parts.S || 0);
    };
    const parseDateTime = (value) => {
        if (value instanceof Date && validDate(value)) return value;
        const serialDate = excelDate(value);
        if (serialDate) return serialDate;
        let text = cleanText(value);
        if (!text) return null;
        const isPm = /下午|PM/i.test(text);
        const isAm = /上午|AM/i.test(text);
        text = text.replace(/上午|下午|AM|PM/ig, ' ').replace(/\s+/g, ' ').trim();
        const match = text.match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:\s+(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?/);
        if (match) {
            let hour = Number(match[4] || 0);
            const minute = Number(match[5] || 0);
            const second = Number(match[6] || 0);
            if (isPm && hour < 12) hour += 12;
            if (isAm && hour === 12) hour = 0;
            const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, minute, second);
            if (validDate(date) && date.getFullYear() === Number(match[1]) && date.getMonth() === Number(match[2]) - 1 && date.getDate() === Number(match[3])) return date;
        }
        const fallback = new Date(text);
        return validDate(fallback) ? fallback : null;
    };
    const parseDate = value => { const parsed = parseDateTime(value); return parsed ? fmtDate(parsed) : ''; };
    const normalizeDafRecord = record => {
        const raw = Array.isArray(record.raw) ? record.raw : [];
        const columns = recordColumns(record);
        const mappedModel = resolveDafModel(record.productCode || raw[columns.productCode]);
        const hasStoredTime = record.dedupTime !== null && record.dedupTime !== undefined && record.dedupTime !== '';
        const parsedTime = hasStoredTime && Number.isFinite(Number(record.dedupTime))
            ? Number(record.dedupTime)
            : (parseDateTime(raw[columns.date])?.getTime() || null);
        return {
            ...record,
            productCode: normalizeDafProductIdentity(record.productCode || raw[columns.productCode]),
            model: mappedModel !== '未識別機種' ? mappedModel : normalizeModelName(record.model),
            machine: cleanText(record.machine),
            dedupKey: normalizeText(record.dedupKey || raw[columns.dedupKey] || ''),
            dedupTime: parsedTime,
            quantity: Number.isFinite(Number(record.quantity)) && Number(record.quantity) > 0
                ? Math.max(1, Math.trunc(Number(record.quantity))) : 1
        };
    };
    const dafRecordQuantity = record => Number.isFinite(Number(record?.quantity)) && Number(record.quantity) > 0
        ? Math.max(1, Math.trunc(Number(record.quantity))) : 1;
    const normalizeBatchModels = batch => {
        const sourceFormat = batch.sourceFormat || (batch.line === 'FT1' ? CURRENT_SOURCE_FORMAT : LEGACY_SOURCE_FORMAT);
        const records = (batch.records || []).map(record => normalizeDafRecord({ ...record, sourceFormat: record.sourceFormat || sourceFormat }));
        return {
            ...batch,
            sourceFormat,
            machine: '',
            modelName: normalizeModelName(batch.modelName),
            records
        };
    };
    const deduplicateRows = rows => {
        const columns = currentDafColumns();
        const grouped = new Map();
        const passthrough = [];
        rows.forEach((row, index) => {
            const key = normalizeText(row[columns.dedupKey]);
            if (!key) {
                passthrough.push({ row, index });
                return;
            }
            const parsedTime = parseDateTime(row[columns.date]);
            const timestamp = parsedTime ? parsedTime.getTime() : Number.MAX_SAFE_INTEGER;
            const previous = grouped.get(key);
            if (!previous || timestamp < previous.timestamp) grouped.set(key, { row, index, timestamp });
        });
        return [...passthrough, ...grouped.values()]
            .sort((a, b) => a.index - b.index)
            .map(item => item.row);
    };
    const decodeBytes = (bytes) => {
        const attempts = ['utf-8', 'big5', 'windows-1252', 'gb18030'];
        for (const encoding of attempts) {
            try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch (e) {}
        }
        return new TextDecoder('utf-8').decode(bytes);
    };
    const readFileRows = async (file) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!bytes.length) throw new Error('檔案是空白檔案');
        const extension = String(file.name || '').split('.').pop().toLowerCase();
        let workbook;
        if (['csv', 'txt'].includes(extension)) {
            workbook = XLSX.read(decodeBytes(bytes), { type: 'string', raw: true, cellDates: true });
        } else if (['xlsx', 'xls', 'xlsm'].includes(extension)) {
            workbook = XLSX.read(bytes, { type: 'array', raw: true, cellDates: true });
        } else {
            throw new Error('不支援的檔案格式，請使用 xlsx、xls、xlsm、csv 或 txt');
        }
        const isExcel = ['xlsx', 'xls', 'xlsm'].includes(extension);
        const rows = SMT_DAF_UPLOAD_UTILS.readWorkbookRows(workbook, {
            requireDetail: isExcel,
            sheetToJson: (sheet, options) => XLSX.utils.sheet_to_json(sheet, options),
            isNonEmptyRow: row => row.some(cell => cleanText(cell) !== '')
        });
        const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
        const minColumns = currentDafColumns().minColumns;
        if (columnCount < minColumns) throw new Error(`${currentDafLabel()} 檔案目前只有 ${columnCount} 欄，至少需要 ${minColumns} 欄才能讀取狀態欄`);
        return { rows, columnCount };
    };

    const findDafModelMatch = value => {
        const code = normalizeDafProductCode(value);
        const model = code && (MODEL_MAPPING[code] || dafModelMappings.value[code]);
        if (model) return [code, model];
        const match = SMT_DAF_UPLOAD_UTILS.matchModelRules(value, dafModelMatchRules.value);
        if (match.conflict || !match.model) return null;
        const identity = normalizeDafProductIdentity(value);
        return identity ? [identity, match.model] : null;
    };
    const resolveDafModel = value => {
        const match = findDafModelMatch(value);
        return match ? normalizeModelName(match[1]) : '未識別機種';
    };
    const detectModel = (rows) => {
        const columns = currentDafColumns();
        const rawValues = [...new Map(rows.map(row => {
            const source = cleanText(row[columns.productCode]);
            if (!source || /^(產品代號|料號|product\s*code|part\s*number|型號|model)\s*[:：]?$/i.test(source)) return ['', null];
            const identity = normalizeDafProductIdentity(source);
            if (!identity) throw new Error('產品代號欄包含多個或格式異常的 FP- 代號，請確認來源資料');
            return [identity, { code: identity, source }];
        }).filter(([key]) => key)).values()];
        const matched = [];
        const unknownProductCodes = [];
        rawValues.forEach(item => {
            const match = findDafModelMatch(item.source);
            if (match && !matched.some(existing => existing.productCode === match[0])) matched.push({ productCode: match[0], model: normalizeModelName(match[1]) });
            if (!match) unknownProductCodes.push(item.code);
        });
        const unknownWorkOrders = new Map(unknownProductCodes.map(code => [normalizeText(code), new Set()]));
        rows.forEach(row => {
            const code = normalizeDafProductIdentity(row[columns.productCode]);
            const workOrder = cleanText(row[columns.workOrder]);
            if (unknownWorkOrders.has(code) && workOrder) unknownWorkOrders.get(code).add(workOrder);
        });
        const unknownProductDetails = unknownProductCodes.map(code => ({
            code,
            rawCode: cleanText(rows.find(row => normalizeDafProductIdentity(row[columns.productCode]) === code)?.[columns.productCode] || code),
            workOrders: [...(unknownWorkOrders.get(normalizeText(code)) || [])]
        }));
        const models = [...new Set(matched.map(item => item.model).filter(Boolean))];
        return {
            model: models.length ? models.map(normalizeModelName).join('、') : '未識別機種',
            productCode: matched.length ? [...new Set(matched.map(item => item.productCode))].join('、') : (unknownProductCodes.join('、') || '未識別產品代碼'),
            unknownProductCodes,
            unknownProductDetails
        };
    };
    const detectDateRange = (rows) => {
        const columns = currentDafColumns();
        const dates = rows.map(row => parseDate(row[columns.date])).filter(Boolean).sort();
        if (!dates.length) return { display: '未識別日期', start: '', end: '', dates: [] };
        const start = dates[0];
        const end = dates[dates.length - 1];
        return { display: start === end ? start : `${start}～${end}`, start, end, dates: [...new Set(dates)] };
    };
    const analyzeFile = async (file, storedMachineReferences = new Map()) => {
        const columns = currentDafColumns();
        const { rows: sourceRows, columnCount } = await readFileRows(file);
        const dataRows = sourceRows.slice(1);
        const dafMachineByKey = new Map([...storedMachineReferences].map(([key, reference]) => [key, reference.machine]));
        const fileMachineReferences = new Map();
        const matchedMachineReferenceKeys = new Set();
        const capturedAt = new Date().toISOString();
        dataRows.forEach(row => {
            if (!isDafMachineReference(row[columns.process])) return;
            const key = normalizeText(row[columns.dedupKey]);
            const machine = detectDafMachine(row[columns.machineOperator]);
            if (!key || !machine) return;
            const previous = dafMachineByKey.get(key);
            const resolvedMachine = previous && previous !== machine ? DAF_MACHINE_UNKNOWN : machine;
            dafMachineByKey.set(key, resolvedMachine);
            fileMachineReferences.set(key, { dedupKey: key, machine: resolvedMachine, capturedAt, sourceFile: file.name });
        });
        const groupedRows = new Map();
        dataRows.forEach(row => {
            const processLine = detectTestProcess(row[0]);
            if (!processLine) return;
            const rows = groupedRows.get(processLine) || [];
            rows.push(row);
            groupedRows.set(processLine, rows);
        });
        const machineReferences = [...fileMachineReferences.values()].filter(reference => isDafMachineLabel(reference.machine));
        if (!groupedRows.size && !machineReferences.length) throw new Error('檔案沒有可辨識的製程資料，請確認 A 欄內容');
        const buildBatch = (processLine, sourceRowsForProcess) => {
            const rows = deduplicateRows(sourceRowsForProcess);
            const duplicateCount = sourceRowsForProcess.length - rows.length;
            const model = detectModel(rows);
            const dateRange = detectDateRange(rows);
            const statuses = rows.map(row => normalizeText(row[columns.status]));
            const goodCount = statuses.filter(status => status === 'GOOD').length;
            const failCount = statuses.filter(status => status === 'FAIL').length;
            const inputCount = goodCount + failCount;
            const unknownStatuses = [...new Set(statuses.filter(status => status && !['GOOD', 'FAIL'].includes(status)))];
            const workOrders = [...new Set(rows.map(row => cleanText(row[columns.workOrder])).filter(Boolean))];
            const workOrderDisplay = workOrders.length ? workOrders.join('、') : '未識別工單';
            const workOrderFileName = workOrders.length === 1 ? workOrders[0] : workOrders.length ? `${workOrders[0]}等${workOrders.length}筆工單` : '未識別工單';
            const records = rows.map(row => {
                const status = normalizeText(row[columns.status]);
                const parsedDateTime = parseDateTime(row[columns.date]);
                const parsedDate = parsedDateTime ? fmtDate(parsedDateTime) : '';
                const isDefect = status === 'FAIL';
                const dedupKey = normalizeText(row[columns.dedupKey]);
                const dafMachine = dafMachineByKey.get(dedupKey);
                if (processLine === 'DAF' && isDafMachineLabel(dafMachine)) matchedMachineReferenceKeys.add(dedupKey);
                return {
                    workOrder: cleanText(row[columns.workOrder]) || '未識別工單',
                    productCode: normalizeDafProductIdentity(row[columns.productCode]),
                    dedupKey,
                    dedupTime: parsedDateTime ? parsedDateTime.getTime() : null,
                    date: parsedDate,
                    defect: isDefect ? (cleanText(row[columns.defect]) || defaultDafDefect(processLine)) : '',
                    status,
                    model: resolveDafModel(row[columns.productCode]),
                    sourceFormat: CURRENT_SOURCE_FORMAT,
                    machine: isMachineClassifiedProcess(processLine)
                        ? (isDafMachineLabel(dafMachine)
                            ? dafMachine
                            : DAF_MACHINE_UNKNOWN)
                        : '',
                    inputIncluded: ['GOOD', 'FAIL'].includes(status),
                    isDefect,
                    raw: Array.from({ length: columnCount }, (_, index) => displayCell(row[index]))
                };
            });
            return {
                id: `${Date.now()}_${processLine}_${Math.random().toString(36).slice(2, 9)}`,
                line: processLine,
                sourceFormat: CURRENT_SOURCE_FORMAT,
                machine: '',
                fileName: file.name,
                uploadedAt: new Date().toISOString(),
                modelName: normalizeModelName(model.model),
                productCode: model.productCode,
                workOrder: workOrderDisplay,
                workOrderFileName,
                reportDate: dateRange.display,
                dateStart: dateRange.start,
                dateEnd: dateRange.end,
                inputCount,
                goodCount,
                failCount,
                yieldRate: inputCount ? (goodCount / inputCount * 100).toFixed(2) : '0.00',
                defectRate: inputCount ? (failCount / inputCount * 100).toFixed(2) : '0.00',
                unknownStatusCount: unknownStatuses.reduce((count, status) => count + statuses.filter(item => item === status).length, 0),
                unknownStatusText: unknownStatuses.join('、') || '無',
                rowCount: rows.length,
                rawColumnCount: columnCount,
                unknownProductCodes: model.unknownProductCodes,
                unknownProductDetails: model.unknownProductDetails,
                duplicateCount,
                rawRowCount: sourceRowsForProcess.length,
                records
            };
        };
        const batches = [...groupedRows.entries()].map(([processLine, rows]) => buildBatch(processLine, rows));
        batches.machineReferences = machineReferences;
        batches.matchedMachineReferenceKeys = matchedMachineReferenceKeys;
        return batches;
    };

    const toRemote = (batch) => ({
        id: batch.id, line: batch.line || currentDafLine(), file_name: batch.fileName, uploaded_at: batch.uploadedAt,
        model_name: batch.modelName, product_code: batch.productCode, work_order: batch.workOrder,
        report_date: batch.reportDate, date_start: batch.dateStart || null, date_end: batch.dateEnd || null,
        input_count: batch.inputCount, good_count: batch.goodCount, fail_count: batch.failCount,
        yield_rate: Number(batch.yieldRate) || 0, defect_rate: Number(batch.defectRate) || 0,
        unknown_status_count: batch.unknownStatusCount, unknown_status_text: batch.unknownStatusText,
        row_count: batch.rowCount, raw_column_count: batch.rawColumnCount, records: batch.records
    });
    const fromRemote = (row) => normalizeBatchModels({
        id: row.id, line: row.line || currentDafLine(), fileName: row.file_name, uploadedAt: row.uploaded_at,
        modelName: normalizeModelName(row.model_name), productCode: row.product_code, workOrder: row.work_order,
        workOrderFileName: row.work_order, reportDate: row.report_date, dateStart: row.date_start || '', dateEnd: row.date_end || '',
        inputCount: row.input_count || 0, goodCount: row.good_count || 0, failCount: row.fail_count || 0,
        yieldRate: Number(row.yield_rate || 0).toFixed(2), defectRate: Number(row.defect_rate || 0).toFixed(2),
        unknownStatusCount: row.unknown_status_count || 0, unknownStatusText: row.unknown_status_text || '無',
        rowCount: row.row_count || 0, rawColumnCount: row.raw_column_count || 10,
        records: row.records || []
    });
    const isGhostDafRow = row => Number(row?.row_count) > 0 && Number(row?.input_count || 0) === 0 && Number(row?.good_count || 0) === 0 && Number(row?.fail_count || 0) === 0 && Number(row?.unknown_status_count || 0) === 0;
    const filterGhostDafRows = rows => (rows || []).filter(row => !isGhostDafRow(row));
    const isMissingDafImportRpc = error => ['PGRST202', '42883'].includes(String(error?.code || ''));
    const isDafStagedImportReady = async () => {
        if (dafStagedImportAvailability !== null) return dafStagedImportAvailability;
        if (!dafStagedImportAvailabilityPromise) {
            dafStagedImportAvailabilityPromise = (async () => {
                const controller = new AbortController();
                try {
                    const { data, error } = await withDafRequestTimeout(
                        _supabase.rpc('daf_log_import_pipeline_ready').abortSignal(controller.signal),
                        '檢查 Supabase 上傳服務', 8000
                    );
                    if (error && !isMissingDafImportRpc(error)) throw error;
                    dafStagedImportAvailability = !error && data === 'staged-v1';
                } catch (error) {
                    controller.abort(error);
                    if (isMissingDafImportRpc(error)) dafStagedImportAvailability = false;
                    else throw new Error(`無法確認 Supabase 分批上傳服務：${error?.message || '連線失敗'}；為避免改走舊流程下載全部 LOG，已停止本次上傳`);
                }
                return dafStagedImportAvailability;
            })().finally(() => { dafStagedImportAvailabilityPromise = null; });
        }
        return dafStagedImportAvailabilityPromise;
    };
    const setDafUploadProgress = (fileName, stage, completed = 0, total = 0) => {
        const percent = total > 0 ? Math.min(100, Math.round(completed / total * 100)) : 0;
        dafUploadProgress.value = { visible: true, fileName: fileName || '', stage: stage || '', completed, total, percent };
    };
    const splitDafRecordsIntoChunks = records => window.SMT_DAF_UPLOAD_UTILS.splitRecordsIntoChunks(records, {
        maxRows: DAF_IMPORT_CHUNK_MAX_ROWS, maxBytes: DAF_IMPORT_CHUNK_MAX_BYTES
    });
    const hashDafImportPayload = payload => window.SMT_DAF_UPLOAD_UTILS.hashPayload(payload);
    const dafImportRetry = async (action, label, retries = 3, timeoutMs = DAF_REMOTE_REQUEST_TIMEOUT_MS, retryJitterMs = 0) => {
        let lastError;
        for (let attempt = 0; attempt < retries; attempt++) {
            const controller = new AbortController();
            try {
                const result = await withDafRequestTimeout(action(controller.signal), label, timeoutMs);
                if (result?.error) throw result.error;
                return result?.data;
            } catch (error) {
                controller.abort(error);
                lastError = error;
                if (isMissingDafImportRpc(error) || !window.SMT_DAF_UPLOAD_UTILS.isRetryableUploadError(error) || attempt === retries - 1) break;
                await new Promise(resolve => setTimeout(resolve, 400 * (2 ** attempt) + Math.floor(Math.random() * retryJitterMs)));
            }
        }
        throw lastError || new Error(`${label}失敗`);
    };
    const runDafImportRequest = async (rpcName, args, label, timeoutMs = DAF_IMPORT_CHUNK_REQUEST_TIMEOUT_MS, retries = 3, context = {}) => {
        const startedAt = Date.now();
        try {
            return await dafImportRetry(
                signal => _supabase.rpc(rpcName, args).abortSignal(signal),
                // Publication holds process locks and rebuilds winners. Never queue
                // another expensive publication behind an ambiguously timed-out one;
                // the caller checks job status/atomic abort before reporting failure.
                label, rpcName === 'daf_finalize_log_import' ? 1 : retries, timeoutMs, 250
            );
        } catch (error) {
            const message = String(error?.message || error || `${label}失敗`);
            throw Object.assign(new Error(message), {
                code: error?.code, details: error?.details, hint: error?.hint,
                status: error?.status, statusCode: error?.statusCode,
                uploadDiagnostic: {
                    phase: label, rpcName, jobId: context.jobId || '', line: context.line || '',
                    chunkIndex: Number.isInteger(context.chunkIndex) ? context.chunkIndex : null,
                    chunkCount: Number.isInteger(context.chunkCount) ? context.chunkCount : null,
                    recordCount: Number.isInteger(context.recordCount) ? context.recordCount : null,
                    payloadBytes: Number.isInteger(context.payloadBytes) ? context.payloadBytes : null,
                    elapsedMs: Math.max(0, Date.now() - startedAt)
                }
            });
        }
    };
    // 參照 upsert、分類更新與刪除皆可安全重試；沿用同一份內容與保存時間。
    // 每次失敗會中止原請求，僅對鎖競爭／暫時性錯誤退避重試，最多四次。
    const runDafMachineReferenceWrite = async (action, label) => {
        try {
            return await dafImportRetry(action, label, 4, DAF_IMPORT_CHUNK_REQUEST_TIMEOUT_MS, 250);
        } catch (error) {
            throw Object.assign(new Error(`${label}：${error?.message || String(error)}`), {
                code: error?.code, details: error?.details, hint: error?.hint,
                status: error?.status, statusCode: error?.statusCode
            });
        }
    };
    const updateDafStagedMachineLabels = async mappings => {
        const unique = [...new Map((mappings || [])
            .filter(item => item?.dedup_key && isDafMachineLabel(item.machine))
            .map(item => [normalizeText(item.dedup_key), { dedup_key: normalizeText(item.dedup_key), machine: item.machine }])).values()]
            .sort((a, b) => a.dedup_key < b.dedup_key ? -1 : a.dedup_key > b.dedup_key ? 1 : 0);
        for (let offset = 0; offset < unique.length; offset += 100) {
            try {
                await runDafMachineReferenceWrite(signal => _supabase.rpc('daf_update_machine_classification', {
                    p_mappings: unique.slice(offset, offset + 100)
                }).abortSignal(signal), '更新既有 DAF／FT1 機台分類');
            } catch (error) { return error; }
        }
        if (unique.length) {
            await window.invalidateDataCache?.();
            for (const line of ['DAF', 'FT1']) {
                for (const key of [...dafDetailLoadedLines]) if (key.startsWith(`${line}|`)) dafDetailLoadedLines.delete(key);
                dafStatsRawRowsCache.delete(line);
            }
            dafDateIndexSource = null;
            dafDashboardCache.clear();
            dafStatsRangeCache.clear();
        }
        return null;
    };
    const DAF_FAILED_IMPORTS_KEY = 'production-daf-failed-import-cleanup-v1';
    const dafPendingAbortJobs = new Set();
    try { JSON.parse(localStorage.getItem(DAF_FAILED_IMPORTS_KEY) || '[]').forEach(id => dafPendingAbortJobs.add(id)); } catch (error) {}
    const saveDafPendingAbortJobs = () => {
        try { localStorage.setItem(DAF_FAILED_IMPORTS_KEY, JSON.stringify([...dafPendingAbortJobs])); } catch (error) {}
    };
    const abortDafStagedImport = async jobId => {
        const result = await runDafImportRequest('daf_abort_log_import', {
            p_job_id: jobId
        }, '清除失敗上傳暫存', DAF_IMPORT_CHUNK_REQUEST_TIMEOUT_MS, 3, { jobId });
        const retired = result?.retired === true && result?.preserved === true && result?.status === 'superseded';
        if (!result?.cleared && !result?.published && !retired) throw new Error('資料庫尚未確認清除失敗上傳');
        dafPendingAbortJobs.delete(jobId);
        saveDafPendingAbortJobs();
        return result;
    };
    const uploadDafBatchesStaged = async (file, batches) => {
        const chunkPlan = [];
        for (const batch of batches) {
            const line = batch.line || currentDafLine();
            splitDafRecordsIntoChunks(batch.records || []).forEach((records, chunkIndex) => {
                chunkPlan.push({ line, chunkIndex, records });
            });
        }
        if (!chunkPlan.length) return { acceptedCount: 0, duplicateCount: 0 };
        const metadata = batches.map(batch => {
            const row = toRemote(batch);
            delete row.records;
            return row;
        });
        const legacyKey = `production-daf-import-v2:${file.name}:${file.size}:${file.lastModified}`;
        try {
            const legacyJob = localStorage.getItem(legacyKey);
            if (legacyJob) { dafPendingAbortJobs.add(legacyJob); saveDafPendingAbortJobs(); }
        } catch (error) {}
        setDafUploadProgress(file.name, '確認前次失敗暫存已清除');
        for (const pendingJobId of [...dafPendingAbortJobs]) await abortDafStagedImport(pendingJobId);
        try { localStorage.removeItem(legacyKey); } catch (error) {}
        const jobId = window.crypto.randomUUID();
        // Keep only the job UUID, never LOG data: a closed/crashed tab can clean
        // its unfinished upload before starting another attempt.
        dafPendingAbortJobs.add(jobId);
        saveDafPendingAbortJobs();
        try {
        setDafUploadProgress(file.name, '建立全新的上傳工作');
        const start = await runDafImportRequest('daf_start_log_import', {
            p_job_id: jobId, p_file_name: file.name, p_metadata: metadata, p_expected_chunks: chunkPlan.length
        }, '建立上傳工作', DAF_IMPORT_CHUNK_REQUEST_TIMEOUT_MS, 3,
        { jobId, chunkCount: chunkPlan.length });
        if (start?.status === 'published') {
            const result = await runDafImportRequest('daf_finalize_log_import', { p_job_id: jobId },
                '確認已完成的上傳', DAF_FINALIZE_REQUEST_TIMEOUT_MS, 3, { jobId, chunkCount: chunkPlan.length });
            dafPendingAbortJobs.delete(jobId);
            saveDafPendingAbortJobs();
            return { acceptedCount: Number(result?.accepted_count) || 0, duplicateCount: Number(result?.duplicate_count) || 0 };
        }
        let completed = 0;
        let firstChunkError = null;
        setDafUploadProgress(file.name, `分批寫入 Supabase（${completed}/${chunkPlan.length}）`, completed, chunkPlan.length);
        let nextChunkIndex = 0;
        const uploadChunkWorker = async () => {
            while (!firstChunkError && nextChunkIndex < chunkPlan.length) {
                const chunk = chunkPlan[nextChunkIndex++];
                try {
                    const payload = JSON.stringify(chunk.records);
                    const contentHash = await hashDafImportPayload(payload);
                    await runDafImportRequest('daf_stage_log_import_chunk', {
                        p_job_id: jobId, p_line: chunk.line, p_chunk_index: chunk.chunkIndex,
                        p_content_hash: contentHash, p_records: chunk.records
                    }, `${processLabel(chunk.line)} 第 ${chunk.chunkIndex + 1} 批寫入`, DAF_IMPORT_CHUNK_REQUEST_TIMEOUT_MS, 3, {
                        jobId, line: chunk.line, chunkIndex: chunk.chunkIndex, chunkCount: chunkPlan.length,
                        recordCount: chunk.records.length, payloadBytes: new TextEncoder().encode(payload).length
                    });
                    completed++;
                    setDafUploadProgress(file.name, `分批寫入 Supabase（${completed}/${chunkPlan.length}）`, completed, chunkPlan.length);
                } catch (error) {
                    firstChunkError ||= error;
                    throw error;
                }
            }
        };
        const pending = Array.from({ length: Math.min(2, chunkPlan.length) }, uploadChunkWorker);
        const chunkResults = await Promise.allSettled(pending);
        const failedChunk = chunkResults.find(result => result.status === 'rejected');
        if (failedChunk) {
            let status;
            try {
                status = await runDafImportRequest('daf_get_log_import_status', { p_job_id: jobId },
                    '確認分批上傳狀態', 10000, 1, { jobId, chunkCount: chunkPlan.length });
            } catch (statusError) {
                const originalError = firstChunkError || failedChunk.reason;
                originalError.uploadDiagnostic ||= {};
                originalError.uploadDiagnostic.statusCheckError = statusError?.message || String(statusError);
                throw originalError;
            }
            const received = Number(status?.received_chunks) || 0;
            if (received !== chunkPlan.length) throw firstChunkError || failedChunk.reason;
        }
        setDafUploadProgress(file.name, '比對跨檔 E 欄並發布資料', chunkPlan.length, chunkPlan.length);
        let finalized;
        try {
            finalized = await runDafImportRequest('daf_finalize_log_import', { p_job_id: jobId },
                '發布上傳資料', DAF_FINALIZE_REQUEST_TIMEOUT_MS, 3, { jobId, chunkCount: chunkPlan.length });
        } catch (error) {
            let status;
            try {
                status = await runDafImportRequest('daf_get_log_import_status', { p_job_id: jobId },
                    '確認發布狀態', 10000, 1, { jobId, chunkCount: chunkPlan.length });
            } catch (statusError) {
                error.uploadDiagnostic ||= {};
                error.uploadDiagnostic.statusCheckError = statusError?.message || String(statusError);
                throw error;
            }
            if (status?.status === 'published') {
                finalized = await runDafImportRequest('daf_finalize_log_import', { p_job_id: jobId },
                    '確認發布結果', DAF_FINALIZE_REQUEST_TIMEOUT_MS, 3, { jobId, chunkCount: chunkPlan.length });
            } else throw error;
        }
        if (!finalized?.published) throw new Error('Supabase 尚未確認發布');
        dafPendingAbortJobs.delete(jobId);
        saveDafPendingAbortJobs();
        if (!(await window.invalidateDataCache?.())) console.warn('上傳已寫入 Supabase，但 Cloudflare 快取未確認失效');
        setDafUploadProgress(file.name, '已發布，正在更新共用摘要', 1, 1);
        return {
            acceptedCount: Number(finalized.accepted_count) || 0,
            duplicateCount: Number(finalized.duplicate_count) || 0
        };
        } catch (error) {
            dafPendingAbortJobs.add(jobId);
            saveDafPendingAbortJobs();
            setDafUploadProgress(file.name, '上傳失敗，正在清除本次暫存');
            let cleanup;
            try { cleanup = await abortDafStagedImport(jobId); }
            catch (cleanupError) {
                throw Object.assign(new Error(`${error?.message || error}；暫存清除未確認：${cleanupError?.message || cleanupError}。下次上傳會先重試清除；離線遺留工作會由伺服器定期清理`), {
                    code: error?.code, details: error?.details, hint: error?.hint,
                    uploadDiagnostic: { ...error?.uploadDiagnostic, cleanupError: cleanupError?.message || String(cleanupError) }
                });
            }
            if (cleanup?.published) {
                try { await window.invalidateDataCache?.(); } catch (cacheError) {}
                return { acceptedCount: Number(cleanup.accepted_count) || 0, duplicateCount: Number(cleanup.duplicate_count) || 0 };
            }
            if (cleanup?.retired) {
                throw Object.assign(new Error('本次上傳工作已被後續版本取代；正式與歷史資料均保留，請重新整理確認最新清單後再上傳'), {
                    code: 'DAF_IMPORT_SUPERSEDED',
                    uploadDiagnostic: { ...error?.uploadDiagnostic, cleanupRetired: true, preserved: true }
                });
            }
            throw Object.assign(new Error(`${error?.message || error}；本次未發布暫存已清除，請重新上傳`), {
                code: error?.code, details: error?.details, hint: error?.hint,
                uploadDiagnostic: { ...error?.uploadDiagnostic, cleanupConfirmed: true }
            });
        }
    };
    const saveRemote = async (batch) => {
        if (!dafRemoteReady.value) return false;
        const { data, error } = await _supabase.from(REMOTE_TABLE).upsert(toRemote(batch), { onConflict: 'id' }).select('id').maybeSingle();
        if (error || !data?.id) { dafRemoteError.value = error?.message || `${currentDafLabel()} 共用資料庫未確認寫入`; return false; }
        return data.id === batch.id;
    };
    const deleteRemote = async (id, batchOverride = null) => {
        if (!dafRemoteReady.value) return false;
        const batch = batchOverride || dafBatches.value.find(item => item.id === id);
        const line = batch?.line || currentDafLine();
        const { error } = await _supabase.from(REMOTE_TABLE).delete().eq('id', id).eq('line', line);
        if (error) { toast(`${currentDafLabel()} 共用資料庫刪除失敗：` + error.message, 'error'); return false; }
        const { data: remaining, error: verifyError } = await _supabase.from(REMOTE_TABLE)
            .select('id').eq('id', id).eq('line', line).limit(1);
        if (verifyError) {
            toast(`${currentDafLabel()} 刪除後無法確認共用資料庫狀態：` + verifyError.message, 'error');
            return false;
        }
        if (remaining?.length) {
            toast(`${currentDafLabel()} 共用資料庫仍保留此檔案，未更新畫面`, 'error');
            return false;
        }
        return true;
    };
    const deleteRemoteDafFileBatches = async fileName => {
        const normalizedFileName = cleanText(fileName);
        if (!normalizedFileName || !_supabase) return false;
        if (await isDafStagedImportReady()) {
            let rpcError = null;
            try {
                const result = await runDafImportRequest('daf_delete_log_file', { p_file_name: normalizedFileName }, '刪除五站檔案', 60000, 1);
                if (result !== true) rpcError = new Error('資料庫未確認刪除');
            } catch (error) { rpcError = error; }
            // A lost response is not proof of failure. Verify the authoritative heads AND list.
            let remains, verifyError;
            try {
                remains = await runDafImportRequest('daf_log_file_exists', { p_file_name: normalizedFileName }, '刪除後資料庫確認', 12000, 1);
            } catch (error) { verifyError = error; }
            if (verifyError || remains !== false) {
                const error = rpcError || verifyError || new Error('資料庫仍保留此檔案，請重新整理後確認');
                dafRemoteError.value = `五站檔案刪除未完成：${error.message || '無法確認刪除'}${error.code ? `（${error.code}）` : ''}`;
                return false;
            }
            return true;
        }
        const { data: existing, error: readError } = await _supabase.from(REMOTE_TABLE)
            .select('id,line').in('line', TEST_PROCESS_IDS).eq('file_name', normalizedFileName);
        if (readError) {
            dafRemoteError.value = `舊檔案批次讀取失敗：${readError.message || '資料讀取失敗'}`;
            return false;
        }
        const ids = [...new Set((existing || []).map(row => row.id).filter(Boolean))];
        for (let index = 0; index < ids.length; index += 100) {
            const chunk = ids.slice(index, index + 100);
            const { error } = await _supabase.from(REMOTE_TABLE).delete()
                .in('id', chunk).in('line', TEST_PROCESS_IDS);
            if (error) {
                dafRemoteError.value = `舊檔案批次刪除失敗：${error.message || '資料刪除失敗'}`;
                return false;
            }
        }
        const { data: remaining, error: verifyError } = await _supabase.from(REMOTE_TABLE)
            .select('id').in('line', TEST_PROCESS_IDS).eq('file_name', normalizedFileName).limit(1);
        if (verifyError || remaining?.length) {
            dafRemoteError.value = verifyError?.message || '舊檔案批次刪除後仍存在，未繼續上傳';
            return false;
        }
        return true;
    };
    const removeLocalDafFileBatches = fileName => {
        const normalizedFileName = cleanText(fileName);
        dafBatches.value = dafBatches.value.filter(batch => cleanText(batch.fileName) !== normalizedFileName);
        dafSummaryBatches.value = dafSummaryBatches.value.filter(batch => cleanText(batch.fileName) !== normalizedFileName);
        dafLastUpload.value = dafBatches.value[0] || dafSummaryBatches.value[0] || null;
    };
    const snapshotDafFileBatches = async fileName => {
        const remoteRows = [];
        for (let offset = 0; ; offset += 1000) {
            const { data: page, error } = await _supabase.from(REMOTE_TABLE).select('*')
                .in('line', TEST_PROCESS_IDS).eq('file_name', cleanText(fileName))
                .order('id', { ascending: true }).range(offset, offset + 999);
            if (error) {
                dafRemoteError.value = `舊檔案備份失敗：${error.message || '資料讀取失敗'}`;
                return null;
            }
            remoteRows.push(...(page || []));
            if (!page || page.length < 1000) break;
        }
        const snapshot = {
            remoteRows,
            localBatches: dafBatches.value.filter(batch => cleanText(batch.fileName) === cleanText(fileName)).map(rebuildDafBatch),
            summaryBatches: dafSummaryBatches.value.filter(batch => cleanText(batch.fileName) === cleanText(fileName)).map(rebuildDafBatch),
            lastUpload: dafLastUpload.value
        };
        return snapshot;
    };
    const replaceDafFileBatches = async fileName => {
        if (!(await deleteRemoteDafFileBatches(fileName))) return false;
        removeLocalDafFileBatches(fileName);
        return true;
    };
    const restoreDafFileReplacement = async (snapshot, incomingBatches = []) => {
        if (!snapshot || !_supabase) return false;
        try {
            let restored = true;
            const incomingIds = [...new Set((incomingBatches || []).map(batch => batch.id).filter(Boolean))];
            for (let offset = 0; offset < incomingIds.length; offset += 100) {
                const ids = incomingIds.slice(offset, offset + 100);
                const { error } = await _supabase.from(REMOTE_TABLE).delete().in('id', ids).in('line', TEST_PROCESS_IDS);
                if (error) restored = false;
                const { data, error: verifyError } = await _supabase.from(REMOTE_TABLE).select('id').in('id', ids);
                if (verifyError || (data || []).length) restored = false;
            }
            for (let offset = 0; offset < snapshot.remoteRows.length; offset += 100) {
                const { error } = await _supabase.from(REMOTE_TABLE).upsert(snapshot.remoteRows.slice(offset, offset + 100), { onConflict: 'id' });
                if (error) restored = false;
            }
            const expectedIds = snapshot.remoteRows.map(row => row.id).filter(Boolean);
            for (let offset = 0; offset < expectedIds.length; offset += 100) {
                const ids = expectedIds.slice(offset, offset + 100);
                const { data, error } = await _supabase.from(REMOTE_TABLE).select('id').in('id', ids);
                if (error || ids.some(id => !(data || []).some(row => row.id === id))) restored = false;
            }
            const restoredBatchIds = new Set(snapshot.localBatches.map(batch => batch.id));
            const restoredSummaryIds = new Set(snapshot.summaryBatches.map(batch => batch.id));
            const incomingIdSet = new Set((incomingBatches || []).map(batch => batch.id).filter(Boolean));
            const currentBatches = dafBatches.value.filter(batch => !restoredBatchIds.has(batch.id) && !incomingIdSet.has(batch.id));
            const currentSummary = dafSummaryBatches.value.filter(batch => !restoredSummaryIds.has(batch.id) && !incomingIdSet.has(batch.id));
            dafBatches.value = [...snapshot.localBatches, ...currentBatches];
            dafSummaryBatches.value = [...snapshot.summaryBatches, ...currentSummary];
            dafLastUpload.value = snapshot.lastUpload || dafBatches.value[0] || dafSummaryBatches.value[0] || null;
            allRecordsCacheSource = null;
            dafDateIndexSource = null;
            dafStatsRangeCache.clear();
            dafDashboardCache.clear();
            if (!restored) dafRemoteError.value = '新檔案寫入失敗，舊檔案回復未能完整確認，請重新整理並檢查共用資料庫';
            return restored;
        } catch (error) {
            dafRemoteError.value = `舊檔案回復失敗：${error.message || '資料庫連線錯誤'}`;
            return false;
        }
    };
    const getDafSummaryCacheUrl = path => {
        const base = String(window.DATA_CACHE_URL || '').replace(/\/$/, '');
        return base ? `${base}${path}` : '';
    };
    const invalidateDafSummaryCache = async () => {
        const url = getDafSummaryCacheUrl('/api/daf-summary/invalidate');
        if (!url) return false;
        try {
            const response = await fetch(url, { method: 'POST' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return true;
        } catch (error) {
            console.warn('Cloudflare 摘要快取清除失敗，改由 Supabase 直讀', error);
            return false;
        }
    };
    const loadDafSummaryRows = async (line, force = false) => {
        const base = getDafSummaryCacheUrl('/api/daf-summary');
        if (!base) return null;
        try {
            const url = new URL(base);
            url.searchParams.set('line', line);
            if (force) url.searchParams.set('refresh', '1');
            const response = await withDafRequestTimeout(fetch(url, { cache: 'no-store' }), `${processLabel(line)} Cloudflare 摘要`, DAF_CACHE_REQUEST_TIMEOUT_MS);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (!Array.isArray(data)) throw new Error('摘要格式錯誤');
            return { data, error: null };
        } catch (error) {
            console.warn(`${processLabel(line)} Cloudflare 摘要讀取失敗，改由 Supabase 直讀`, error);
            return null;
        }
    };
    const loadDafDetailRows = async (line, start = '', end = '', force = false) => {
        if (!window.fetchCachedJson) return null;
        try {
            const params = new URLSearchParams({ line });
            if (start) params.set('start', start);
            if (end) params.set('end', end);
            const data = await withDafRequestTimeout(window.fetchCachedJson(`/api/daf-details?${params.toString()}`, { force }), `${processLabel(line)} Cloudflare 明細`, DAF_CACHE_REQUEST_TIMEOUT_MS);
            if (!Array.isArray(data)) throw new Error('明細格式錯誤');
            return { data, error: null };
        } catch (error) {
            console.warn(`${processLabel(line)} Cloudflare 明細讀取失敗，改由 Supabase 直讀`, error);
            return null;
        }
    };
    const loadDafVersionsFromSupabase = async () => {
        const data = [];
        for (let offset = 0; ; offset += 100) {
            const { data: page, error } = await _supabase.from(REMOTE_TABLE)
                .select(REMOTE_VERSION_COLUMNS).in('line', TEST_PROCESS_IDS).order('id', { ascending: true }).range(offset, offset + 99);
            if (error) throw error;
            data.push(...(page || []));
            if (!page || page.length < 100) break;
        }
        const versions = {};
        for (const line of TEST_PROCESS_IDS) {
            const rows = (data || []).filter(row => row.line === line);
            const signature = rows.map(row => [
                row.id, row.file_name, row.uploaded_at, row.model_name, row.product_code, row.work_order,
                row.report_date, row.date_start, row.date_end, row.row_count, row.raw_column_count,
                row.input_count, row.good_count, row.fail_count, row.yield_rate, row.defect_rate,
                row.unknown_status_count, row.unknown_status_text
            ].join('|')).join('\n');
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(signature));
            const version = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
            versions[line] = { version, count: rows.length };
        }
        return versions;
    };
    const loadDafVersionsFromCache = async force => {
        if (!window.fetchCachedJson) throw new Error('Cloudflare 版本快取不可用');
        const lines = TEST_PROCESS_IDS.join(',');
        const result = await withDafRequestTimeout(
            window.fetchCachedJson(`/api/daf-version?lines=${encodeURIComponent(lines)}`, { force }),
            '測試製程版本資訊快取', DAF_CACHE_REQUEST_TIMEOUT_MS
        );
        if (!result?.versions) throw new Error('版本資訊格式錯誤');
        return result.versions;
    };
    const loadDafVersions = async (force = false) => {
        if (!force && dafRemoteVersions && Date.now() - dafRemoteVersionsLoadedAt < 60000) return dafRemoteVersions;
        try {
            // 先使用跨電腦共用的 Cloudflare 快取，避免每台瀏覽器分頁讀取整份批次摘要。
            dafRemoteVersions = await loadDafVersionsFromCache(force);
            dafRemoteVersionsLoadedAt = Date.now();
            return dafRemoteVersions;
        } catch (cacheError) {
            console.warn('測試製程版本資訊快取讀取失敗，改由 Supabase 直讀', cacheError);
            try {
                dafRemoteVersions = await withDafRequestTimeout(loadDafVersionsFromSupabase(), '測試製程版本資訊直讀', 8000);
                dafRemoteVersionsLoadedAt = Date.now();
                return dafRemoteVersions;
            } catch (supabaseError) {
                console.warn('測試製程版本資訊直讀失敗，沿用既有統計結果', supabaseError);
                return null;
            }
        }
    };
    const sameDafLineVersion = (left, right, lines) => Boolean(left && right && lines.every(line => left[line] && right[line] && left[line].version === right[line].version));
    const stripSharedDafResult = result => {
        if (!result) return null;
        const { rows, ...summary } = result;
        return JSON.parse(JSON.stringify({ ...summary, rows: [], sharedSnapshot: true }));
    };
    const mergeSharedQtyRows = (target, rows, keyName = 'name') => {
        (rows || []).forEach(row => {
            const key = row?.[keyName] || row?.name;
            if (!key) return;
            target[key] = (target[key] || 0) + (Number(row.qty) || 0);
        });
    };
    const mergeSharedDetailRows = (target, rows) => {
        (rows || []).forEach(row => {
            const key = row?.name || row?.workOrder;
            if (!key) return;
            const item = target[key] || (target[key] = { qty: 0, byModel: {}, byWorkOrder: {}, byMachine: {} });
            item.qty += Number(row.qty) || 0;
            mergeSharedQtyRows(item.byModel, row.byModel);
            mergeSharedQtyRows(item.byWorkOrder, row.byWorkOrder);
            mergeSharedQtyRows(item.byMachine, row.byMachine);
        });
    };
    const mergeSharedAggregateRows = (target, rows) => {
        (rows || []).forEach(row => {
            const key = row?.name || row?.workOrder;
            if (!key) return;
            const item = target[key] || (target[key] = { input: 0, good: 0, defects: 0, byType: {}, byModel: {}, byWorkOrder: {}, byMachine: {} });
            item.input += Number(row.input) || 0;
            item.good += Number(row.good) || 0;
            item.defects += Number(row.defects) || 0;
            mergeSharedDetailRows(item.byType, row.byType);
            mergeSharedDetailRows(item.byModel, row.byModel);
            mergeSharedDetailRows(item.byWorkOrder, row.byWorkOrder);
            mergeSharedAggregateRows(item.byMachine, row.byMachine);
        });
    };
    const sharedQtyRows = (map, total) => Object.entries(map || {})
        .map(([name, qty]) => ({ name, qty, ratio: mapRate(qty, total) }))
        .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'zh-Hant'));
    const sharedDetailRows = (map, total) => Object.entries(map || {})
        .map(([name, value]) => ({ name, qty: value.qty, ratio: mapRate(value.qty, total), byModel: sharedQtyRows(value.byModel, value.qty), byWorkOrder: sharedQtyRows(value.byWorkOrder, value.qty), byMachine: sharedQtyRows(value.byMachine, value.qty) }))
        .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'zh-Hant'));
    const sharedAggregateRows = (map, totalDefects) => Object.entries(map || {})
        .map(([name, value]) => ({ name, input: value.input, good: value.good, defects: value.defects, yieldRate: mapRate(value.good, value.input), defectRate: mapRate(value.defects, value.input), ratio: mapRate(value.defects, totalDefects) }))
        .sort((a, b) => b.defects - a.defects || b.input - a.input);
    const mergeSharedDafResults = summaries => {
        const typeMap = {};
        const modelMap = {};
        const workOrderMap = {};
        const machineMap = {};
        const sourceFiles = new Set();
        const unknownStatuses = new Set();
        let totalInput = 0;
        let totalGood = 0;
        let totalDefects = 0;
        let totalRows = 0;
        let unknownStatusCount = 0;
        const daily = [];
        (summaries || []).forEach(summary => {
            if (!summary) return;
            totalInput += Number(summary.totalInput) || 0;
            totalGood += Number(summary.totalGood) || 0;
            totalDefects += Number(summary.totalDefects) || 0;
            totalRows += Number(summary.totalRows) || 0;
            unknownStatusCount += Number(summary.unknownStatusCount) || 0;
            String(summary.unknownStatusText || '').split('、').filter(text => text && text !== '無').forEach(text => unknownStatuses.add(text));
            (summary.sourceFiles || []).forEach(file => sourceFiles.add(file));
            daily.push(...(summary.daily || []));
            (summary.byType || []).forEach(row => {
                const target = typeMap[row.name] || (typeMap[row.name] = { qty: 0, byModel: {}, byWorkOrder: {}, byMachine: {} });
                target.qty += Number(row.qty) || 0;
                mergeSharedQtyRows(target.byModel, row.byModel);
                mergeSharedQtyRows(target.byWorkOrder, row.byWorkOrder);
                mergeSharedQtyRows(target.byMachine, row.byMachine);
            });
            (summary.byModel || []).forEach(row => {
                const target = modelMap[row.name] || (modelMap[row.name] = { input: 0, good: 0, defects: 0, byType: {}, byWorkOrder: {}, byMachine: {} });
                target.input += Number(row.input) || 0;
                target.good += Number(row.good) || 0;
                target.defects += Number(row.defects) || 0;
                mergeSharedDetailRows(target.byType, row.byType);
                mergeSharedDetailRows(target.byWorkOrder, row.byWorkOrder);
                mergeSharedAggregateRows(target.byMachine, row.byMachine);
            });
            (summary.byWorkOrder || []).forEach(row => {
                const key = row.workOrder || row.name;
                const target = workOrderMap[key] || (workOrderMap[key] = { input: 0, good: 0, defects: 0, byType: {}, byModel: {}, byMachine: {} });
                target.input += Number(row.input) || 0;
                target.good += Number(row.good) || 0;
                target.defects += Number(row.defects) || 0;
                mergeSharedDetailRows(target.byType, row.byType);
                mergeSharedDetailRows(target.byModel, row.byModel);
                mergeSharedAggregateRows(target.byMachine, row.byMachine);
            });
            (summary.byMachine || []).forEach(row => {
                const key = row?.name;
                if (!key) return;
                const target = machineMap[key] || (machineMap[key] = { input: 0, good: 0, defects: 0, byType: {}, byModel: {}, byWorkOrder: {} });
                target.input += Number(row.input) || 0;
                target.good += Number(row.good) || 0;
                target.defects += Number(row.defects) || 0;
                mergeSharedDetailRows(target.byType, row.byType);
                mergeSharedAggregateRows(target.byModel, row.byModel);
                mergeSharedAggregateRows(target.byWorkOrder, row.byWorkOrder);
            });
        });
        const byType = Object.entries(typeMap).map(([name, value]) => ({
            name,
            qty: value.qty,
            inputRatio: mapRate(value.qty, totalInput),
            ratio: mapRate(value.qty, totalDefects),
            byModel: sharedQtyRows(value.byModel, value.qty),
            byWorkOrder: sharedQtyRows(value.byWorkOrder, value.qty),
            byMachine: sharedQtyRows(value.byMachine, value.qty)
        })).sort((a, b) => b.qty - a.qty);
        const byModel = Object.entries(modelMap).map(([name, value]) => ({
            name,
            input: value.input,
            good: value.good,
            defects: value.defects,
            yieldRate: mapRate(value.good, value.input),
            defectRate: mapRate(value.defects, value.input),
            ratio: mapRate(value.defects, totalDefects),
            byType: sharedDetailRows(value.byType, value.defects),
            byWorkOrder: sharedDetailRows(value.byWorkOrder, value.input),
            byMachine: sharedAggregateRows(value.byMachine, value.defects)
        })).sort((a, b) => b.defects - a.defects || b.input - a.input);
        const byWorkOrder = Object.entries(workOrderMap).map(([workOrder, value]) => ({
            workOrder,
            name: workOrder,
            model: Object.keys(value.byModel).join(' / ') || '未識別機種',
            input: value.input,
            good: value.good,
            defects: value.defects,
            yieldRate: mapRate(value.good, value.input),
            defectRate: mapRate(value.defects, value.input),
            ratio: mapRate(value.defects, totalDefects),
            byType: sharedDetailRows(value.byType, value.defects),
            byModel: sharedDetailRows(value.byModel, value.input),
            byMachine: sharedAggregateRows(value.byMachine, value.defects)
        })).sort((a, b) => b.defects - a.defects || b.input - a.input);
        const byMachine = Object.entries(machineMap).map(([name, value]) => ({
            name,
            input: value.input,
            good: value.good,
            defects: value.defects,
            yieldRate: mapRate(value.good, value.input),
            defectRate: mapRate(value.defects, value.input),
            ratio: mapRate(value.defects, totalDefects),
            byType: sharedDetailRows(value.byType, value.defects),
            byModel: sharedAggregateRows(value.byModel, value.defects),
            byWorkOrder: sharedAggregateRows(value.byWorkOrder, value.defects)
        })).sort((a, b) => b.input - a.input);
        const sortedDaily = daily.sort((a, b) => String(a.date).localeCompare(String(b.date)));
        return {
            totalInput,
            totalGood,
            totalDefects,
            yieldRate: mapRate(totalGood, totalInput),
            defectRate: mapRate(totalDefects, totalInput),
            unknownStatusCount,
            unknownStatusText: [...unknownStatuses].join('、') || '無',
            totalDays: sortedDaily.length,
            totalRows,
            sourceFiles: [...sourceFiles],
            byType,
            byModel,
            byWorkOrder,
            byMachine,
            daily: sortedDaily,
            rows: [],
            sharedSnapshot: true
        };
    };
    const sharedRowQty = (rows, name) => Number((rows || []).find(row => (row?.name || row?.workOrder) === name)?.qty) || 0;
    const sharedDefectQty = (rows, key, name) => (rows || []).reduce((sum, row) => sum + sharedRowQty(row?.[key], name), 0);
    const filterSharedDafSummary = (summary, filter) => {
        if (!summary) return null;
        const model = filter.model || 'all';
        const workOrder = filter.workOrder || 'all';
        if (model === 'all' && workOrder === 'all') return summary;
        const modelRow = model === 'all' ? null : (summary.byModel || []).find(row => row.name === model);
        const workOrderRow = workOrder === 'all' ? null : (summary.byWorkOrder || []).find(row => (row.workOrder || row.name) === workOrder);
        if ((model !== 'all' && !modelRow) || (workOrder !== 'all' && !workOrderRow)) return null;
        const filteredDaily = (input, good, defects, byType, byMachine) => (summary.daily || []).map(day => ({
            ...day,
            input,
            total: input,
            good,
            defects,
            yieldRate: mapRate(good, input),
            defectRate: mapRate(defects, input),
            byType: Object.fromEntries((byType || []).map(row => [row.name, row.qty])),
            byMachine: byMachine || []
        }));
        if (model !== 'all' && workOrder === 'all') {
            const byWorkOrder = (modelRow.byWorkOrder || []).map(row => {
                const name = row.name || row.workOrder;
                const defects = sharedDefectQty(modelRow.byType, 'byWorkOrder', name);
                return { name, workOrder: name, model, input: Number(row.qty) || 0, good: Math.max(0, (Number(row.qty) || 0) - defects), defects, byType: (modelRow.byType || []).map(item => ({ ...item, qty: sharedRowQty(item.byWorkOrder, name) })).filter(item => item.qty > 0), byModel: [{ name: model, qty: Number(row.qty) || 0 }] };
            });
            return { ...summary, totalInput: modelRow.input, totalGood: modelRow.good, totalDefects: modelRow.defects, byType: modelRow.byType || [], byModel: [modelRow], byWorkOrder, byMachine: modelRow.byMachine || [], daily: filteredDaily(modelRow.input, modelRow.good, modelRow.defects, modelRow.byType, modelRow.byMachine), totalRows: modelRow.input };
        }
        if (model === 'all' && workOrder !== 'all') {
            const byModel = (workOrderRow.byModel || []).map(row => {
                const name = row.name || row.model;
                const defects = sharedDefectQty(workOrderRow.byType, 'byModel', name);
                return { name, input: Number(row.qty) || 0, good: Math.max(0, (Number(row.qty) || 0) - defects), defects, byType: (workOrderRow.byType || []).map(item => ({ ...item, qty: sharedRowQty(item.byModel, name) })).filter(item => item.qty > 0), byWorkOrder: [{ name: workOrder, qty: Number(row.qty) || 0 }] };
            });
            return { ...summary, totalInput: workOrderRow.input, totalGood: workOrderRow.good, totalDefects: workOrderRow.defects, byType: workOrderRow.byType || [], byModel, byWorkOrder: [workOrderRow], byMachine: workOrderRow.byMachine || [], daily: filteredDaily(workOrderRow.input, workOrderRow.good, workOrderRow.defects, workOrderRow.byType, workOrderRow.byMachine), totalRows: workOrderRow.input };
        }
        const input = sharedRowQty(modelRow.byWorkOrder, workOrder);
        const defects = sharedDefectQty(modelRow.byType, 'byWorkOrder', workOrder);
        if (!input) return null;
        const byType = (modelRow.byType || []).map(item => ({ ...item, qty: sharedRowQty(item.byWorkOrder, workOrder) })).filter(item => item.qty > 0);
        const selectedModel = { ...modelRow, input, good: Math.max(0, input - defects), defects, byType, byWorkOrder: [{ name: workOrder, qty: input }], byMachine: [] };
        const selectedWorkOrder = { name: workOrder, workOrder, model, input, good: Math.max(0, input - defects), defects, byType, byModel: [{ name: model, qty: input }], byMachine: [] };
        return { ...summary, totalInput: input, totalGood: selectedModel.good, totalDefects: defects, byType, byModel: [selectedModel], byWorkOrder: [selectedWorkOrder], byMachine: [], daily: filteredDaily(input, selectedModel.good, defects, byType, []), totalRows: input };
    };
    const createSharedDafStatsSnapshot = (versions, sourceFilter = dafStatsFilter.value, sourceResults = dafStatsResults.value) => {
        const filter = dafStatsRangeInfo(sourceFilter);
        const results = {};
        const days = {};
        Object.keys(sourceResults || {}).forEach(line => {
            const result = sourceResults[line];
            if (!TEST_PROCESS_IDS.includes(line) || !result || result.summaryOnly) return;
            results[line] = stripSharedDafResult(result);
            const groupedRows = {};
            (result?.rows || []).forEach(row => {
                if (!row.date) return;
                if (!groupedRows[row.date]) groupedRows[row.date] = [];
                groupedRows[row.date].push(row);
            });
            if (Object.keys(groupedRows).length) {
                days[line] = Object.fromEntries(Object.entries(groupedRows).map(([date, rows]) => [date, stripSharedDafResult(buildDafSummary(rows, line))]));
            } else {
                if (!result.sharedSnapshot) days[line] = {};
                else if (dafStatsRangeContains(dafSharedStatsSnapshot?.filter, filter)) {
                    days[line] = Object.fromEntries(Object.entries(dafSharedStatsSnapshot?.days?.[line] || {})
                        .filter(([date]) => (!filter.start || date >= filter.start) && (!filter.end || date <= filter.end)));
                }
            }
        });
        return { kind: 'production-daf-stats-snapshot-v2-weighted', machineClassificationVersion: DAF_MACHINE_CLASSIFICATION_VERSION, filter, versions: versions || null, results, days };
    };
    const sharedDafSnapshotResult = (line, filter, snapshot = dafSharedStatsSnapshot) => {
        if (!snapshot?.filter) return null;
        const requestedModel = filter.model || 'all';
        const requestedWorkOrder = filter.workOrder || 'all';
        if ((snapshot.filter.model !== 'all' && snapshot.filter.model !== requestedModel) || (snapshot.filter.workOrder !== 'all' && snapshot.filter.workOrder !== requestedWorkOrder)) return null;
        if (!dafStatsRangeContains(snapshot.filter, dafStatsRangeInfo(filter))) return null;
        if (!snapshot.results?.[line]) return null;
        const hasDays = Object.keys(snapshot.days?.[line] || {}).length > 0;
        if (!hasDays && (filter.start !== snapshot.filter.start || filter.end !== snapshot.filter.end)) return null;
        const sourceSummaries = hasDays
            ? Object.entries(snapshot.days[line]).filter(([date]) => (!filter.start || date >= filter.start) && (!filter.end || date <= filter.end)).map(([, summary]) => summary)
            : [snapshot.results?.[line]];
        const summaries = sourceSummaries.map(summary => filterSharedDafSummary(summary, filter)).filter(Boolean);
        return mergeSharedDafResults(summaries);
    };
    const parseSharedDafStatsState = row => {
        const state = Array.isArray(row?.records) ? row.records[0] : row?.records;
        if (!state || !['shared-production-daf-stats-v1', LEGACY_SHARED_STATS_KIND].includes(state.kind)) return null;
        const start = String(state.start || '');
        const end = String(state.end || '');
        if (!start || !end || start > end) return null;
        return {
            start,
            end,
            model: String(state.model || 'all'),
            workOrder: String(state.workOrder || 'all'),
            quickMode: ['day', 'week', 'month'].includes(state.quickMode) ? state.quickMode : null,
            quickOffset: Number.isFinite(Number(state.quickOffset)) ? Number(state.quickOffset) : 0,
            updatedAt: String(state.updatedAt || row.uploaded_at || ''),
            snapshot: ['production-daf-stats-snapshot-v1', 'production-daf-stats-snapshot-v2-weighted', LEGACY_STATS_SNAPSHOT_V1_KIND, LEGACY_STATS_SNAPSHOT_V2_KIND].includes(state.snapshot?.kind)
                ? state.snapshot : null
        };
    };
    const saveSharedDafStatsStateInternal = async (versions, sourceFilter = dafStatsFilter.value, sourceResults = dafStatsResults.value, sourceQuickMode = dafQuickMode.value, sourceQuickOffset = dafQuickOffset.value) => {
        if (!isUnifiedTestLine()) return true;
        const updatedAt = new Date().toISOString();
        const snapshot = createSharedDafStatsSnapshot(versions, sourceFilter, sourceResults);
        const state = {
            kind: 'shared-production-daf-stats-v1',
            start: sourceFilter.start || '',
            end: sourceFilter.end || '',
            model: sourceFilter.model || 'all',
            workOrder: sourceFilter.workOrder || 'all',
            quickMode: sourceQuickMode || null,
            quickOffset: Number(sourceQuickOffset) || 0,
            versions: versions || null,
            machineClassificationVersion: DAF_MACHINE_CLASSIFICATION_VERSION,
            snapshot,
            updatedAt
        };
        const snapshotLine = Object.keys(snapshot.results)[0];
        if (!snapshotLine) return false;
        const stateKey = [snapshotLine, state.start, state.end, state.model, state.workOrder].join('|');
        const stateDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stateKey));
        const stateId = `${SHARED_STATS_STATE_ID}:${snapshotLine}:${[...new Uint8Array(stateDigest)].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
        const row = {
            id: stateId,
            line: SHARED_STATS_STATE_LINE,
            file_name: '系統共用數據統計狀態',
            uploaded_at: updatedAt,
            model_name: null,
            product_code: null,
            work_order: null,
            report_date: `${state.start}～${state.end}`,
            date_start: state.start,
            date_end: state.end,
            input_count: 0,
            good_count: 0,
            fail_count: 0,
            yield_rate: 0,
            defect_rate: 0,
            unknown_status_count: 0,
            unknown_status_text: null,
            row_count: 0,
            raw_column_count: 0,
            records: [state]
        };
        const { data: saved, error } = await _supabase.from(REMOTE_TABLE).upsert(row, { onConflict: 'id' }).select('id').maybeSingle();
        if (error || saved?.id !== stateId) {
            console.warn('共用數據統計狀態保存失敗', error);
            return false;
        }
        dafSharedStatsSnapshot = snapshot;
        dafSharedStatsUpdatedAt = updatedAt;
        const cachedEntry = dafStatsRangeCache.get(dafStatsRangeKey(sourceFilter));
        if (cachedEntry) cachedEntry.snapshot = snapshot;
        // 統計快照更新後只清除統計快取，不清除五站摘要與明細快取。
        if (window.invalidateStatsStateCache && !(await window.invalidateStatsStateCache())) {
            // 快取服務暫時不可用時不否定已成功寫入 Supabase 的統計結果；讀取端會直讀唯一資料源。
            console.warn('共用數據統計狀態快取清除失敗，保留 Supabase 已寫入結果');
        }
        return true;
    };
    const saveSharedDafStatsState = (...args) => {
        const request = saveSharedDafStatsStateInternal(...args).catch(error => {
            console.warn('共用數據統計狀態保存失敗', error);
            return false;
        });
        dafStatsSharedSavePromise = request;
        request.then(() => {
            if (dafStatsSharedSavePromise === request) dafStatsSharedSavePromise = null;
        }, () => {
            if (dafStatsSharedSavePromise === request) dafStatsSharedSavePromise = null;
        });
        return request;
    };
    const loadSharedDafStatsState = async ({ force = false, applyFilter = true } = {}) => {
        if (!isUnifiedTestLine() || currentTab.value !== 'stats') return false;
        if (dafSharedStatsLoadPromise) {
            if (force) {
                dafSharedStatsForceQueued = true;
                dafSharedStatsQueuedApplyFilter = applyFilter;
            }
            return dafSharedStatsLoadPromise;
        }
        const request = (async () => {
            if (dafStatsSharedSavePromise) {
                try { await dafStatsSharedSavePromise; } catch (error) { console.warn('等待共用數據統計狀態保存失敗', error); }
            }
            const interactionVersion = dafStatsInteractionVersion;
            let rows = [];
            let error = null;
            try {
                for (let offset = 0; ; offset += 100) {
                    const pageResult = await withDafRequestTimeout(
                        _supabase.from(REMOTE_TABLE)
                            .select('id,file_name,uploaded_at,records')
                            .eq('line', SHARED_STATS_STATE_LINE)
                            .eq('file_name', '系統共用數據統計狀態')
                            .order('uploaded_at', { ascending: false }).order('id', { ascending: true })
                            .range(offset, offset + 99),
                        '共用數據統計狀態直讀', 8000
                    );
                    if (pageResult.error) { error = pageResult.error; break; }
                    rows.push(...(pageResult.data || []));
                    if (!pageResult.data || pageResult.data.length < 100) break;
                }
                const linePrefixes = [SHARED_STATS_STATE_ID, LEGACY_SHARED_STATS_STATE_ID].map(id => `${id}:${currentDafLine()}`);
                rows = rows.filter(item => linePrefixes.some(prefix => item.id === prefix || item.id.startsWith(`${prefix}:`)));
                if (!error && !rows.length) {
                    const legacy = await withDafRequestTimeout(
                        _supabase.from(REMOTE_TABLE).select('id,file_name,uploaded_at,records').in('id', [SHARED_STATS_STATE_ID, LEGACY_SHARED_STATS_STATE_ID]),
                        '舊版共用統計狀態直讀', 8000
                    );
                    error = legacy.error;
                    if (legacy.data) rows = legacy.data;
                }
            } catch (requestError) {
                error = requestError;
            }
            if (error) {
                console.warn('共用數據統計狀態直讀失敗，改用 Cloudflare 備援', error);
                try {
                    rows = window.fetchCachedJson
                        ? await withDafRequestTimeout(window.fetchCachedJson(`/api/daf-stats-state?line=${currentDafLine()}`), '共用數據統計狀態備援', 15000)
                        : null;
                    if (!Array.isArray(rows)) rows = rows ? [rows] : [];
                    error = rows.length === 0 && !window.fetchCachedJson ? new Error('沒有可用的快取備援') : null;
                } catch (fallbackError) {
                    error = fallbackError;
                }
            }
            if (error) {
                console.warn('共用數據統計狀態讀取失敗', error);
                return false;
            }
            const parsedStates = rows.map(row => ({ row, state: parseSharedDafStatsState(row) }))
                .filter(item => item.state?.snapshot?.results?.[currentDafLine()]);
            let eligibleStates = parsedStates;
            if (!applyFilter) {
                const requested = dafStatsRangeInfo();
                eligibleStates = parsedStates.filter(({ state }) => {
                    const source = state.snapshot.filter;
                    return dafStatsRangeContains(source, requested)
                        && (source.model === 'all' || source.model === requested.model)
                        && (source.workOrder === 'all' || source.workOrder === requested.workOrder);
                }).sort((a, b) => {
                    const span = state => !state.start || !state.end ? Number.MAX_SAFE_INTEGER : (Date.parse(`${state.end}T00:00:00Z`) - Date.parse(`${state.start}T00:00:00Z`));
                    return span(a.state) - span(b.state) || b.state.updatedAt.localeCompare(a.state.updatedAt);
                });
            } else {
                eligibleStates.sort((a, b) => b.state.updatedAt.localeCompare(a.state.updatedAt));
            }
            const state = eligibleStates[0]?.state;
            if (!state) {
                if (!applyFilter) void calculateDafStats(false, { refreshRemote: true, publishShared: true });
                return false;
            }
            // 使用者已改日期、製程篩選或按下手動統計時，不能讓較早開始的背景同步覆蓋目前操作。
            if (interactionVersion !== dafStatsInteractionVersion) return false;
            // Realtime 會回送本機剛寫入的同一筆快照；已套用相同時間戳時直接略過，避免自己觸發自己而無限重算。
            if (state.updatedAt === dafSharedStatsUpdatedAt && dafSharedStatsActiveLine === currentDafLine() && dafStatsResult.value) return true;
            dafSharedStatsUpdatedAt = state.updatedAt;
            dafSharedStatsActiveLine = currentDafLine();
            applyingDafSharedStats = true;
            if (applyFilter) {
                dafStatsFilter.value = {
                    start: state.start, end: state.end, model: state.model, workOrder: state.workOrder,
                    defectName: dafDefectFilterByLine.value[currentDafLine()] || 'all'
                };
                dafQuickMode.value = state.quickMode;
                dafQuickOffset.value = state.quickOffset;
                await Vue.nextTick();
            }
            applyingDafSharedStats = false;
            saveDafStatsState();
            if (state.snapshot) {
                dafSharedStatsSnapshot = state.snapshot;
                const sharedResults = Object.fromEntries(Object.entries(state.snapshot.results || {}).map(([line, result]) => [line, stripSharedDafResult(result)]));
                const localEntry = dafStatsRangeCache.get(dafStatsRangeKey());
                const snapshotLines = Object.keys(state.snapshot.results || {});
                const canPreserveLocalRows = Boolean(localEntry && (!state.snapshot.versions || !localEntry.versions || sameDafLineVersion(localEntry.versions, state.snapshot.versions, snapshotLines)));
                const results = Object.fromEntries(Object.keys(sharedResults).map(line => {
                    const sharedResult = sharedResults[line];
                    const localResult = canPreserveLocalRows ? localEntry.results?.[line] : null;
                    const resultWithRows = localResult && !localResult.sharedSnapshot && Array.isArray(localResult.rows)
                        ? { ...sharedResult, rows: localResult.rows, sharedSnapshot: false }
                        : sharedResult;
                    return [line, sharedDafSnapshotResult(line, dafStatsRangeInfo(), state.snapshot) || resultWithRows];
                }));
                dafStatsResults.value = results;
                dafStatsResult.value = results[currentDafLine()] || null;
                const cachedEntry = dafStatsRangeCache.get(dafStatsRangeKey());
                dafStatsRangeCache.set(dafStatsRangeKey(), {
                    filter: dafStatsRangeInfo(),
                    versions: state.snapshot.versions || null,
                    results: { ...(cachedEntry?.results || {}), ...results },
                    snapshot: state.snapshot
                });

                // 先套用 Supabase 共用快照，版本查詢較慢時也不能讓統計頁保持空白。
                const currentVersions = await loadDafVersions(false);
                const snapshotVersionsChanged = Boolean(currentVersions && snapshotLines.some(line =>
                    !state.snapshot.versions || !sameDafLineVersion(state.snapshot.versions, currentVersions, [line])
                ));
                const snapshotNeedsRefresh = !isWeightedStatsSnapshot(state.snapshot.kind)
                    || snapshotVersionsChanged
                    || state.snapshot.machineClassificationVersion !== DAF_MACHINE_CLASSIFICATION_VERSION
                    || TEST_PROCESS_IDS.some(line => {
                    const result = state.snapshot.results?.[line];
                    // 摘要快照本身可跨電腦直接顯示；完整 raw LOG 僅在使用者手動按下執行統計時載入。
                    return result && !result.summaryOnly && !result.sourceFiles?.length && dafSummaryHasDataForRange(line, state);
                });
                if (snapshotNeedsRefresh) {
                    // 共用快照可能在某站明細尚未完成時被保存為 0 筆；不能把它當成最新統計結果。
                    // 保留剛套用的共用快照，背景重新整理失敗時也不能讓頁面變成空白。
                    if (!state.snapshot.results?.[currentDafLine()]) return false;
                    void calculateDafStats(false, { refreshRemote: true, publishShared: true });
                    return false;
                }
                return true;
            }
            await calculateDafStats(false);
            return Boolean(dafStatsResult.value);
        })().finally(() => {
            if (dafSharedStatsLoadPromise === request) dafSharedStatsLoadPromise = null;
            applyingDafSharedStats = false;
            if (dafSharedStatsForceQueued && !dafStatsLoading.value) {
                dafSharedStatsForceQueued = false;
                const queuedApplyFilter = dafSharedStatsQueuedApplyFilter;
                dafSharedStatsQueuedApplyFilter = true;
                queueMicrotask(() => {
                    if (currentTab.value === 'stats' && isUnifiedTestLine()) void loadSharedDafStatsState({ force: true, applyFilter: queuedApplyFilter });
                });
            }
        });
        dafSharedStatsLoadPromise = request;
        return request;
    };
    const loadDafRemoteRowsFromSupabase = async (line = currentDafLine(), includeRecords = false, { start = '', end = '', signal } = {}) => {
        if (includeRecords) {
            const stagedResult = await _supabase.rpc('daf_get_log_process_details', {
                p_line: line, p_start: start, p_end: end
            }).abortSignal(signal);
            if (!stagedResult.error) return { data: stagedResult.data || [], error: null };
            if (!isMissingDafImportRpc(stagedResult.error)) return { data: [], error: stagedResult.error };
        }
        const summaryRows = [];
        for (let offset = 0; ; offset += 100) {
            let summaryQuery = _supabase.from(REMOTE_TABLE)
                .select(REMOTE_SUMMARY_COLUMNS).eq('line', line).order('uploaded_at', { ascending: false }).order('id', { ascending: true }).abortSignal(signal);
            if (start) summaryQuery = summaryQuery.gte('date_end', start);
            if (end) summaryQuery = summaryQuery.lte('date_start', end);
            const { data: page, error } = await summaryQuery.range(offset, offset + 99);
            if (error) return { data: summaryRows, error };
            summaryRows.push(...(page || []));
            if (!page || page.length < 100) break;
        }
        if (!includeRecords) return { data: summaryRows, error: null };
        const detailRows = [];
        for (let offset = 0; offset < summaryRows.length; offset += 4) {
            const summaries = summaryRows.slice(offset, offset + 4);
            const ids = summaries.map(summary => summary.id).filter(Boolean);
            if (!ids.length) continue;
            const { data: page, error } = await _supabase.from(REMOTE_TABLE)
                .select(REMOTE_DETAIL_COLUMNS).eq('line', line).in('id', ids).abortSignal(signal);
            if (!error) {
                detailRows.push(...(page || []));
                continue;
            }
            // 大批次查詢遇到 Supabase statement timeout 時，降級為單批次讀取，避免整次統計變成空白。
            const fallbackResults = await Promise.all(summaries.map(async summary => {
                const result = await _supabase.from(REMOTE_TABLE)
                    .select(REMOTE_DETAIL_COLUMNS).eq('line', line).eq('id', summary.id).abortSignal(signal).maybeSingle();
                return result;
            }));
            const fallbackError = fallbackResults.find(result => result.error)?.error;
            if (fallbackError) return { data: detailRows, error: fallbackError };
            detailRows.push(...fallbackResults.map(result => result.data).filter(Boolean));
        }
        // 批次必須完整保存；日期篩選僅在統計時執行，不能將裁切的 records 回寫資料庫。
        return { data: detailRows, error: null };
    };
    const loadDafRemoteRows = async (line = currentDafLine(), includeRecords = false, { force = false, start = '', end = '', allowCacheFallback = true } = {}) => {
        let directResult;
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(new Error('Supabase 請求逾時')), DAF_REMOTE_REQUEST_TIMEOUT_MS);
        try {
            directResult = await withDafRequestTimeout(
                loadDafRemoteRowsFromSupabase(line, includeRecords, { start, end, signal: controller.signal }),
                `${processLabel(line)} Supabase ${includeRecords ? '明細' : '摘要'}`
            );
        } catch (error) {
            directResult = { data: [], error };
        } finally {
            clearTimeout(abortTimer);
        }
        if (!directResult.error) return { ...directResult, source: 'supabase' };
        if (!allowCacheFallback) return directResult;
        console.warn(`${processLabel(line)} Supabase 直讀失敗，改用 Cloudflare 備援`, directResult.error);
        try {
            const cachedResult = await withDafRequestTimeout(
                includeRecords ? loadDafDetailRows(line, start, end, force) : loadDafSummaryRows(line, force),
                `${processLabel(line)} Cloudflare 備援`,
                DAF_CACHE_REQUEST_TIMEOUT_MS
            );
            return cachedResult ? { ...cachedResult, source: 'cloudflare-fallback' } : directResult;
        } catch (fallbackError) {
            console.warn(`${processLabel(line)} Cloudflare 備援也失敗`, fallbackError);
            return { ...directResult, error: fallbackError || directResult.error };
        }
    };
    const rebuildDafBatch = batch => {
        const hasRecords = Array.isArray(batch.records) && batch.records.length > 0;
        if (!hasRecords && Number(batch.rowCount) > 0) return {
            ...batch,
            inputCount: Number(batch.inputCount) || 0,
            goodCount: Number(batch.goodCount) || 0,
            failCount: Number(batch.failCount) || 0,
            yieldRate: Number(batch.yieldRate || 0).toFixed(2),
            defectRate: Number(batch.defectRate || 0).toFixed(2),
            unknownStatusCount: Number(batch.unknownStatusCount) || 0,
            unknownStatusText: batch.unknownStatusText || '無',
            rowCount: Number(batch.rowCount) || 0,
            records: []
        };
        const records = (batch.records || []).map(normalizeDafRecord);
        const inputRecords = records.filter(record => record.inputIncluded);
        const statuses = records.map(record => normalizeText(record.status));
        const dates = [...new Set(records.map(record => record.date).filter(Boolean))].sort();
        const workOrders = [...new Set(records.map(record => cleanText(record.workOrder)).filter(Boolean))];
        const products = [...new Set(records.map(record => cleanText(record.productCode)).filter(Boolean))];
        const models = [...new Set(records.map(record => normalizeModelName(record.model)).filter(model => model !== '未識別機種'))];
        const goodCount = inputRecords.filter(record => record.status === 'GOOD').reduce((sum, record) => sum + dafRecordQuantity(record), 0);
        const failCount = inputRecords.filter(record => record.status === 'FAIL').reduce((sum, record) => sum + dafRecordQuantity(record), 0);
        const inputCount = inputRecords.reduce((sum, record) => sum + dafRecordQuantity(record), 0);
        const unknownStatuses = [...new Set(statuses.filter(status => status && !['GOOD', 'FAIL'].includes(status)))];
        const dateStart = dates[0] || batch.dateStart || '';
        const dateEnd = dates[dates.length - 1] || batch.dateEnd || dateStart;
        return {
            ...batch,
            machine: '',
            modelName: models.length ? models.join('、') : normalizeModelName(batch.modelName),
            productCode: products.join('、') || batch.productCode || '未識別產品代碼',
            workOrder: workOrders.length ? workOrders.join('、') : (batch.workOrder || '未識別工單'),
            workOrderFileName: workOrders.length === 1 ? workOrders[0] : workOrders.length ? `${workOrders[0]}等${workOrders.length}筆工單` : (batch.workOrderFileName || '未識別工單'),
            reportDate: dateStart ? (dateStart === dateEnd ? dateStart : `${dateStart}～${dateEnd}`) : (batch.reportDate || '未識別日期'),
            dateStart,
            dateEnd,
            inputCount,
            goodCount,
            failCount,
            yieldRate: inputCount ? (goodCount / inputCount * 100).toFixed(2) : '0.00',
            defectRate: inputCount ? (failCount / inputCount * 100).toFixed(2) : '0.00',
            unknownStatusCount: records.filter(record => record.status && !['GOOD', 'FAIL'].includes(record.status)).reduce((sum, record) => sum + dafRecordQuantity(record), 0),
            unknownStatusText: unknownStatuses.join('、') || '無',
            rowCount: records.reduce((sum, record) => sum + dafRecordQuantity(record), 0),
            records
        };
    };
    const deduplicateDafBatches = batches => {
        const normalized = (batches || []).map(rebuildDafBatch);
        const selected = new Map();
        const duplicates = new Set();
        let duplicateCount = 0;
        normalized.forEach(batch => (batch.records || []).forEach(record => {
            if (!record.dedupKey) return;
            const timestamp = recordTimestamp(record);
            const key = `${batch.line || currentDafLine()}::${record.dedupKey}`;
            const previous = selected.get(key);
            if (!previous) {
                selected.set(key, { record, timestamp });
                return;
            }
            duplicateCount++;
            if (timestamp < previous.timestamp) {
                duplicates.add(previous.record);
                selected.set(key, { record, timestamp });
            } else {
                duplicates.add(record);
            }
        }));
        return {
            batches: normalized.map(batch => rebuildDafBatch({
                ...batch,
                records: (batch.records || []).filter(record => !duplicates.has(record))
            })),
            duplicateCount
        };
    };
    const recordTimestamp = record => {
        const stored = Number(record?.dedupTime);
        if (Number.isFinite(stored) && stored > 0) return stored;
        const parsed = parseDateTime(record?.date);
        return parsed ? parsed.getTime() : Number.MAX_SAFE_INTEGER;
    };
    const earliestRecord = records => (records || []).reduce((earliest, record) => {
        if (!earliest || recordTimestamp(record) < recordTimestamp(earliest)) return record;
        return earliest;
    }, null);
    const dafBatchSignature = batch => (batch.records || []).map(record => [
        record.dedupKey, record.dedupTime, record.date, record.status,
        record.workOrder, record.productCode, record.defect, record.model, record.machine, record.quantity
    ].join('|')).join('\n');
    const syncDafRemoteChanges = async (before, after) => {
        if (!dafRemoteReady.value) return false;
        const beforeIds = new Set((before || []).map(batch => batch.id));
        const afterById = new Map((after || []).map(batch => [batch.id, batch]));
        let success = true;
        for (const oldBatch of before || []) {
            const nextBatch = afterById.get(oldBatch.id);
            if (!nextBatch) {
                if (!(await deleteRemote(oldBatch.id, oldBatch))) success = false;
            } else if (dafBatchSignature(oldBatch) !== dafBatchSignature(nextBatch)) {
                if (!(await saveRemote(nextBatch))) success = false;
            }
        }
        for (const newBatch of after || []) {
            if (!beforeIds.has(newBatch.id) && !(await saveRemote(newBatch))) success = false;
        }
        return success;
    };
    const syncDafFileReplacementAtomically = async (fileName, before, after) => {
        const beforeById = new Map((before || []).map(batch => [batch.id, batch]));
        const afterById = new Map((after || []).map(batch => [batch.id, batch]));
        const deleteIds = [...beforeById.keys()].filter(id => !afterById.has(id));
        const rows = (after || []).filter(batch => {
            const previous = beforeById.get(batch.id);
            return !previous || dafBatchSignature(previous) !== dafBatchSignature(batch);
        }).map(toRemote);
        // 多批次／大檔一次塞進單一 RPC 會讓 PostgreSQL 解析／寫入整包 JSONB 超時。
        // 交由上傳流程先備份同名舊檔，再以逐批 upsert 寫入，失敗時可回復。
        const affectedRows = rows.reduce((total, row) => total + (Number(row.row_count) || 0), 0);
        if (rows.length > 1 || affectedRows > DAF_ATOMIC_REPLACE_MAX_ROWS) {
            return { saved: false, unavailable: true, error: new Error('批次資料量較大，改用備份後逐批寫入') };
        }
        try {
            const { data, error } = await _supabase.rpc('replace_daf_log_file_atomic', {
                p_file_name: cleanText(fileName), p_delete_ids: deleteIds, p_rows: rows
            });
            if (error) {
                // 57014 = PostgreSQL statement timeout；RPC 交易已取消，安全改走已備份的分批備援。
                const unavailable = ['PGRST202', '42883', '57014'].includes(error.code);
                return { saved: false, unavailable, error };
            }
            return { saved: data === true, unavailable: false };
        } catch (error) {
            return { saved: false, unavailable: false, error };
        }
    };
    const collectDafMachineMap = () => {
        const machineMap = new Map();
        dafMachineReferenceCache.forEach((reference, key) => {
            if (isDafMachineLabel(reference?.machine)) machineMap.set(normalizeText(key), reference.machine);
        });
        dafBatches.value.filter(batch => (batch.line || 'DAF') === 'DAF').forEach(batch => {
            (batch.records || []).forEach(record => {
                const key = normalizeText(record.dedupKey);
                if (key && isDafMachineLabel(record.machine)) machineMap.set(key, record.machine);
            });
        });
        return machineMap;
    };
    const applyDafMachineMapToBatches = (batches, machineMap) => {
        let changed = false;
        const changedBatchIds = [];
        const nextBatches = (batches || []).map(batch => {
            if (!isMachineClassifiedProcess(batch.line) || !Array.isArray(batch.records) || !batch.records.length) return batch;
            let batchChanged = false;
            const records = batch.records.map(record => {
                const machine = machineMap.get(normalizeText(record.dedupKey));
                if (!isDafMachineLabel(machine) || record.machine === machine) return record;
                batchChanged = true;
                return { ...record, machine };
            });
            if (!batchChanged) return batch;
            changed = true;
            changedBatchIds.push(batch.id);
            return rebuildDafBatch({ ...batch, records });
        });
        return { batches: nextBatches, changed, changedBatchIds };
    };
    const syncDafMachineClassificationRemotely = async (batches, machineMap, changedBatchIds) => {
        const changedIds = new Set(changedBatchIds || []);
        if (await isDafStagedImportReady()) {
            const mappings = new Map();
            for (const batch of (batches || []).filter(item => changedIds.has(item.id))) {
                for (const record of batch.records || []) {
                    const key = normalizeText(record.dedupKey);
                    const machine = machineMap.get(key);
                    if (key && isDafMachineLabel(machine)) mappings.set(key, machine);
                }
            }
            if (!mappings.size) return true;
            const error = await updateDafStagedMachineLabels([...mappings].map(([dedup_key, machine]) => ({ dedup_key, machine })));
            if (error) return false;
            return true;
        }
        for (const batch of (batches || []).filter(item => changedIds.has(item.id))) {
            const { data: remoteRow, error } = await _supabase.from(REMOTE_TABLE)
                .select(REMOTE_DETAIL_COLUMNS).eq('id', batch.id).eq('line', batch.line).maybeSingle();
            if (error || !remoteRow) return false;
            const remoteBatch = fromRemote(remoteRow);
            const remapped = applyDafMachineMapToBatches([remoteBatch], machineMap);
            if (remapped.changed && !(await saveRemote(remapped.batches[0]))) return false;
        }
        return true;
    };
    const syncLoadedDafMachineClassification = async (line, { start = '', end = '' } = {}) => {
        if (!isMachineClassifiedProcess(line)) return true;
        if (!dafMachineReferenceCache.size) await loadDafMachineReferences();
        let machineMap = collectDafMachineMap();
        if (line === 'FT1' && !dafDetailRangeLoaded('DAF', start, end)) {
            await ensureDafProcessDetails('DAF', { start, end });
            machineMap = collectDafMachineMap();
        }
        if (!machineMap.size) return true;
        const before = dafBatches.value;
        const applied = applyDafMachineMapToBatches(before, machineMap);
        if (!applied.changed) return true;
        if (!(await syncDafMachineClassificationRemotely(applied.batches, machineMap, applied.changedBatchIds))) return false;
        dafBatches.value = applied.batches;
        allRecordsCacheSource = null;
        dafDateIndexSource = null;
        dafStatsRangeCache.clear();
        dafDashboardCache.clear();
        return true;
    };
    const mergeDafBatches = async (incomingBatches, { replaceFileName = '' } = {}) => {
        const before = dafBatches.value.map(rebuildDafBatch)
            .filter(batch => !replaceFileName || cleanText(batch.fileName) !== cleanText(replaceFileName));
        const existingByKey = new Map();
        before.forEach(batch => (batch.records || []).forEach(record => {
            const rawKey = normalizeText(record.dedupKey);
            if (!rawKey) return;
            const key = `${batch.line || currentDafLine()}::${rawKey}`;
            if (!existingByKey.has(key)) existingByKey.set(key, []);
            existingByKey.get(key).push(record);
        }));
        const incomingKeys = new Set();
        const keepExisting = new Set();
        const existingRecordUpdates = new Map();
        const keepIncoming = new Set();
        let duplicateCount = 0;
        (incomingBatches || []).forEach(incoming => {
            (incoming.records || []).forEach(record => {
                const rawKey = normalizeText(record.dedupKey);
                if (!rawKey) {
                    keepIncoming.add(record);
                    return;
                }
                const key = `${incoming.line || currentDafLine()}::${rawKey}`;
                incomingKeys.add(key);
                const existingRecords = existingByKey.get(key) || [];
                if (!existingRecords.length) {
                    keepIncoming.add(record);
                    return;
                }
                duplicateCount++;
                const winner = earliestRecord([...existingRecords, record]);
                if (winner === record) keepIncoming.add(record);
                else {
                    if ((!winner.machine || winner.machine === DAF_MACHINE_UNKNOWN) && record.machine && record.machine !== DAF_MACHINE_UNKNOWN) {
                        existingRecordUpdates.set(winner, { ...winner, machine: record.machine });
                    }
                    keepExisting.add(winner);
                }
            });
        });
        const retained = before.map(batch => {
            const records = (batch.records || []).filter(record => {
                const rawKey = normalizeText(record.dedupKey);
                if (!rawKey) return true;
                const key = `${batch.line || currentDafLine()}::${rawKey}`;
                return !incomingKeys.has(key) || keepExisting.has(record);
            }).map(record => existingRecordUpdates.get(record) || record);
            return { ...batch, records };
        });
        const incoming = (incomingBatches || []).map(batch => ({ ...batch, records: (batch.records || []).filter(record => keepIncoming.has(record)) }));
        const incomingIds = new Set(incoming.map(batch => batch.id));
        const merged = deduplicateDafBatches([...retained, ...incoming]);
        const incomingHadRecords = new Set((incomingBatches || [])
            .filter(batch => Array.isArray(batch.records) && batch.records.length)
            .map(batch => batch.id));
        const batches = merged.batches.filter(batch => !(incomingIds.has(batch.id) && incomingHadRecords.has(batch.id) && !batch.records.length));
        const remoteResult = replaceFileName
            ? await syncDafFileReplacementAtomically(replaceFileName, before, batches)
            : { saved: await syncDafRemoteChanges(before, batches), unavailable: false };
        if (!remoteResult.saved) return {
            batches: [], incomingBatches: [], duplicateCount: duplicateCount + merged.duplicateCount,
            remoteSaved: false, atomicUnavailable: remoteResult.unavailable, remoteError: remoteResult.error
        };
        dafBatches.value = batches;
        const savedIncomingBatches = batches.filter(batch => incomingIds.has(batch.id));
        dafLastUpload.value = savedIncomingBatches[0] || batches[0] || null;
        learnModelMappings(batches);
        return { batches, incomingBatches: savedIncomingBatches, duplicateCount: duplicateCount + merged.duplicateCount, remoteSaved: remoteResult.saved };
    };
    const mergeDafBatch = async incoming => {
        const result = await mergeDafBatches([incoming]);
        return { batch: result.incomingBatches?.[0] || null, duplicateCount: result.duplicateCount, remoteSaved: result.remoteSaved };
    };
    let dafLoadRequestId = 0;
    let dafRemoteLoadPromise = null;
    let dafRemoteLoadLine = '';
    const dafDetailLoadedLines = new Set();
    const dafDetailLoadPromises = new Map();
    // 統計專用明細不放進 Vue 深層響應式狀態，避免八月大量 LOG 轉成 Proxy 後卡住畫面。
    const dafStatsRawRowsCache = new Map();
    let dafDetailLoadGeneration = 0;
    const dafDetailLineGenerations = new Map();
    const invalidateDafDetailLoads = ({ clearBatches = false } = {}) => {
        dafDetailLoadGeneration += 1;
        dafDetailLoadedLines.clear();
        dafDetailLoadPromises.clear();
        dafDetailLineGenerations.clear();
        if (clearBatches) dafStatsRawRowsCache.clear();
        if (clearBatches) dafBatches.value = [];
    };
    let dafRemoteChangeChannel = null;
    const probeDafRemote = async lines => {
        const results = await Promise.all(lines.map(line => _supabase.from(REMOTE_TABLE).select('id').eq('line', line).limit(1)));
        return results.find(result => result.error)?.error || null;
    };
    const ensureDafRemoteConnection = async () => {
        if (dafRemoteLoadPromise) {
            try {
                await withDafRequestTimeout(dafRemoteLoadPromise, `${currentDafLabel()} 共用資料庫同步`, DAF_REMOTE_REQUEST_TIMEOUT_MS);
            } catch (error) { console.warn(`${currentDafLabel()} 共用資料庫連線等待失敗`, error); }
            if (dafRemoteReady.value) return true;
        }
        if (dafRemoteReady.value) return true;
        dafRemoteChecking.value = true;
        let probeError = null;
        try {
            probeError = await withDafRequestTimeout(probeDafRemote(TEST_PROCESS_IDS), '共用資料庫連線探測', 8000);
        } catch (error) {
            probeError = error;
        }
        if (probeError) {
            dafRemoteReady.value = false;
            dafRemoteChecking.value = false;
            dafRemoteError.value = probeError.code === 'PGRST205' ? '尚未建立 DAF 檔案統計共用資料表' : (probeError.message || '共用資料庫連線失敗');
            return false;
        }
        dafRemoteReady.value = true;
        dafRemoteChecking.value = false;
        dafRemoteError.value = '';
        return true;
    };
    const dafDetailRangeLoaded = (line, start = '', end = '') => [...dafDetailLoadedLines].some(key => {
        const [loadedLine, loadedStart = '', loadedEnd = ''] = key.split('|');
        if (loadedLine !== line) return false;
        const startCovered = !loadedStart || (start && loadedStart <= start);
        const endCovered = !loadedEnd || (end && loadedEnd >= end);
        return startCovered && endCovered;
    });
    const mergeDafDetailBatches = (existingBatches, remoteBatches, line, { replaceStart = '', replaceEnd = '' } = {}) => {
        const recordsOutsideRange = records => (records || []).filter(record => {
            if (!replaceStart && !replaceEnd) return false;
            const date = record.date || '';
            if (!date) return true;
            if (replaceStart && date < replaceStart) return true;
            if (replaceEnd && date > replaceEnd) return true;
            return false;
        });
        const batchMap = new Map();
        existingBatches.forEach(batch => {
            if (batch.line !== line) {
                batchMap.set(batch.id, batch);
                return;
            }
            const records = replaceStart || replaceEnd ? recordsOutsideRange(batch.records) : (batch.records || []);
            if (records.length) batchMap.set(batch.id, { ...batch, records });
        });
        remoteBatches.forEach(batch => {
            // 遠端返回完整批次，必須整筆取代；合併會復活已刪除／修改的 records。
            batchMap.set(batch.id, batch);
        });
        return deduplicateDafBatches([...batchMap.values()]).batches;
    };
    const ensureDafProcessDetails = async (line, { force = false, start = '', end = '', statsOnly = false, onError } = {}) => {
        if (!TEST_PROCESS_IDS.includes(line)) return true;
        // 統計明細不等待背景連線探測；直接由 Supabase／Cloudflare 讀取並自行決定備援，避免探測卡住整個統計。
        const rangeKey = `${line}|${start}|${end}`;
        const loadGeneration = dafDetailLoadGeneration;
        const lineGeneration = dafDetailLineGenerations.get(line) || 0;
        const isCurrentLoad = () => loadGeneration === dafDetailLoadGeneration && lineGeneration === (dafDetailLineGenerations.get(line) || 0);
        const cachedStats = dafStatsRawRowsCache.get(line);
        if (statsOnly && !force && cachedStats && dafStatsRangeContains(cachedStats.filter, { start, end, model: 'all', workOrder: 'all' })) return true;
        if (force) {
            for (const key of dafDetailLoadedLines) if (key.startsWith(`${line}|`)) dafDetailLoadedLines.delete(key);
            dafStatsRawRowsCache.delete(line);
        }
        if (!statsOnly && !force && dafDetailRangeLoaded(line, start, end)) return true;
        let request = dafDetailLoadPromises.get(rangeKey);
        if (!request) {
            request = (async () => {
            const dateSegments = statsOnly ? splitDafDateRange(start, end) : [{ start, end }];
            const loadedSegments = [];
            for (let index = 0; index < dateSegments.length; index++) {
                if (!isCurrentLoad()) return false;
                const range = dateSegments[index];
                if (statsOnly && dateSegments.length > 1) {
                    dafStatsLoadingMessage.value = `${processLabel(line)} 統計資料載入中（${index + 1}/${dateSegments.length} 段，每段最多 7 天）…`;
                }
                const result = await loadDafRemoteRows(line, true, { force, ...range });
                if (result.error) {
                    dafRemoteError.value = `${processLabel(line)} 明細載入失敗：${result.error.message || '資料讀取失敗'}`;
                    return false;
                }
                loadedSegments.push({ range, rows: result.data || [] });
            }
            const result = {
                data: dateSegments.length > 1 ? mergeDafDateSegmentRows(loadedSegments) : (loadedSegments[0]?.rows || []),
                error: null
            };
            if (!isCurrentLoad()) return false;
            return { batches: filterGhostDafRows(result.data || []).map(fromRemote), generation: loadGeneration };
            })().finally(() => { if (dafDetailLoadPromises.get(rangeKey) === request) dafDetailLoadPromises.delete(rangeKey); });
            dafDetailLoadPromises.set(rangeKey, request);
        }
        const remoteResult = await request;
        if (!remoteResult || remoteResult === false || !isCurrentLoad()) {
            onError?.(new Error(`${processLabel(line)} 明細載入未完成，可能已逾時或被新的同步取代`));
            return false;
        }
        const remoteBatches = remoteResult.batches;
        if (statsOnly) {
            let normalized = deduplicateDafBatches(remoteBatches).batches;
            if (isMachineClassifiedProcess(line)) {
                if (!dafMachineReferenceCache.size) {
                    try { await withDafRequestTimeout(loadDafMachineReferences(), `${processLabel(line)} 機台參照`, 8000); }
                    catch (error) { console.warn(`${processLabel(line)} 機台參照讀取逾時，保留原始機台標記`, error); }
                }
                const machineMap = collectDafMachineMap();
                if (machineMap.size) normalized = applyDafMachineMapToBatches(normalized, machineMap).batches;
            }
            if (!isCurrentLoad()) return false;
            dafStatsRawRowsCache.set(line, {
                filter: { start, end, model: 'all', workOrder: 'all' },
                rows: normalized.flatMap(batch => (batch.records || []).map(record => ({
                    ...record, processLine: batch.line || line, fileName: batch.fileName, batchId: batch.id
                })))
            });
            return true;
        }
        dafBatches.value = mergeDafDetailBatches(dafBatches.value, remoteBatches, line, force ? { replaceStart: start, replaceEnd: end } : {});
        if (!(await syncLoadedDafMachineClassification(line, { start, end }))) {
            dafRemoteError.value = `${processLabel(line)} 機台分類同步失敗，已保留原始統計資料`;
        }
        if (!isCurrentLoad()) return false;
        dafDetailLoadedLines.add(rangeKey);
        if (dafStatsResults.value[line] && !dafStatsResults.value[line].summaryOnly) {
            dafStatsResults.value = { ...dafStatsResults.value, [line]: buildDafStats(line, dafStatsFilter.value) };
            if (currentDafLine() === line) dafStatsResult.value = dafStatsResults.value[line];
        }
        return true;
    };
    const refreshDafAfterRemoteLoad = (line, { refreshDetails = false } = {}) => {
        if (currentLine.value !== line) return;
        if (refreshDetails && currentTab.value === 'stats') calculateDafStats(false, { publishShared: true });
        if (!ctx.refreshDashboard) return;
        Promise.resolve(ctx.refreshDashboard()).then(refreshed => {
            if (refreshed !== false && currentTab.value === 'dashboard' && ctx.initDashboardCharts) return ctx.initDashboardCharts();
            return null;
        }).catch(error => console.warn(`${currentDafLabel()} 儀表板背景更新失敗`, error));
    };
    const loadDafData = async ({ background = false, force = false, allowDuringUpload = false, authoritative = false } = {}) => {
        if (dafDeletingFile.value && !authoritative) return true;
        // 上傳前的完整明細比對期間，摘要刷新不可清除明細載入世代；否則仍在等待的
        // Supabase 請求會被誤判為「同步取代」，導致整份檔案被拒絕。
        if (dafUploadInProgress && !allowDuringUpload) {
            dafRemoteRefreshQueued = true;
            return true;
        }
        const line = isUnifiedTestLine() ? 'TEST' : currentDafLine();
        const remoteLoadKey = isUnifiedTestLine() ? `TEST:${currentDafLine()}` : line;
        const preserveStats = currentTab.value === 'stats';
        if (dafRemoteLoadPromise && dafRemoteLoadLine === remoteLoadKey) {
            if (background && !force) return true;
            await dafRemoteLoadPromise;
            if (!force) return true;
        }
        const requestId = ++dafLoadRequestId;
        if (!isDafLikeLine()) return;
        dafRemoteReady.value = false;
        dafRemoteChecking.value = true;
        dafRemoteError.value = '';
        dafRemoteLoadLine = remoteLoadKey;
        const remotePromise = (async () => {
            const processLines = isUnifiedTestLine() ? [currentDafLine()] : [line];
            if (requestId !== dafLoadRequestId || currentLine.value !== (isUnifiedTestLine() ? 'TEST' : line)) return;
            // 儀表板只讀摘要欄位；完整 records 延後到統計／明細明確操作時才讀取。
            // 五個製程只載入摘要欄位，並行取得後一次替換畫面，避免清單先只出現最新檔案或逐站等待。
            const remoteResults = await Promise.all(processLines.map(processLine => loadDafRemoteRows(processLine, false, { force, allowCacheFallback: !authoritative })));
            // 若刷新是在上傳開始前啟動，等網路回來時也不可再套用舊摘要或清掉明細快取。
            if (dafUploadInProgress && !allowDuringUpload) {
                dafRemoteRefreshQueued = true;
                dafRemoteChecking.value = false;
                return;
            }
            const error = remoteResults.find(result => result.error)?.error || null;
            const usedCloudflareFallback = remoteResults.some(result => result.source === 'cloudflare-fallback');
            const remoteRows = remoteResults.flatMap(result => result.data || []);
            if (dafDeletingFile.value && !authoritative) return;
            if (requestId !== dafLoadRequestId || currentLine.value !== (isUnifiedTestLine() ? 'TEST' : line)) return;
            if (error) {
                dafRemoteChecking.value = false;
                dafRemoteError.value = `資料庫已連線，但部分 LOG 載入失敗：${error.message || '資料讀取失敗'}`;
                // 短暫連線失敗時保留上一份已確認畫面，並以錯誤狀態標示讀取失敗。
            } else {
                dafRemoteReady.value = !usedCloudflareFallback;
                dafRemoteChecking.value = false;
                dafRemoteError.value = usedCloudflareFallback ? 'Supabase 直讀暫時失敗，目前顯示 Cloudflare 備援資料' : '';
                const remoteBatches = filterGhostDafRows(remoteRows || []).map(fromRemote);
                const previous = dafSummaryBatches.value.filter(batch => processLines.includes(batch.line));
                const signature = batches => JSON.stringify([...batches].map(batch => [
                    batch.id, batch.line, batch.fileName, batch.uploadedAt, batch.dateStart, batch.dateEnd,
                    batch.modelName, batch.productCode, batch.workOrder, batch.rowCount, batch.inputCount,
                    batch.goodCount, batch.failCount, batch.unknownStatusCount, batch.unknownStatusText
                ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
                const changed = signature(previous) !== signature(remoteBatches);
                if (changed) processLines.forEach(clearDafProcessDerivedState);
                dafSummaryBatches.value = [...dafSummaryBatches.value.filter(batch => !processLines.includes(batch.line)), ...remoteBatches];
            }
            learnModelMappings(dafSummaryBatches.value);
            dafLastUpload.value = summaryBatchesForCurrentLine()[0] || null;
        })();
        dafRemoteLoadPromise = remotePromise;
        const settled = remotePromise.finally(() => {
            if (dafRemoteLoadPromise === remotePromise) {
                dafRemoteLoadPromise = null;
                dafRemoteLoadLine = '';
                if (requestId !== dafLoadRequestId && currentLine.value === line) loadDafData({ background: true });
            }
        });
        if (background) {
            await settled;
            refreshDafAfterRemoteLoad(line);
            return true;
        }
        await settled;
        refreshDafAfterRemoteLoad(line, { refreshDetails: true });
        return true;
    };

    const clearDafProcessDerivedState = (line, { preserveStatsRaw = false } = {}) => {
        if (!TEST_PROCESS_IDS.includes(line)) return;
        dafDetailLineGenerations.set(line, (dafDetailLineGenerations.get(line) || 0) + 1);
        dafDetailLoadedLines.forEach(key => { if (key.startsWith(`${line}|`)) dafDetailLoadedLines.delete(key); });
        dafDetailLoadPromises.forEach((_, key) => { if (key.startsWith(`${line}|`)) dafDetailLoadPromises.delete(key); });
        if (!preserveStatsRaw) dafStatsRawRowsCache.delete(line);
        dafBatches.value = dafBatches.value.filter(batch => (batch.line || 'DAF') !== line);
        dafStatsRangeCache.forEach(entry => {
            if (entry.results?.[line]) {
                entry.results = { ...entry.results };
                delete entry.results[line];
            }
            if (entry.snapshot?.results?.[line]) {
                entry.snapshot = { ...entry.snapshot, results: { ...entry.snapshot.results }, days: { ...entry.snapshot.days } };
                delete entry.snapshot.results[line];
                delete entry.snapshot.days[line];
            }
        });
        for (const [key, entry] of dafStatsRangeCache) if (!Object.keys(entry.results || {}).length) dafStatsRangeCache.delete(key);
        const visible = { ...dafStatsResults.value };
        delete visible[line];
        dafStatsResults.value = visible;
        if (currentDafLine() === line) dafStatsResult.value = null;
        if (dafSharedStatsSnapshot?.results?.[line]) dafSharedStatsSnapshot = null;
        dafRemoteVersions = null;
        dafRemoteVersionsLoadedAt = 0;
        dafDateIndexSource = null;
        dafDashboardCache.clear();
    };
    const refreshDafViewsAfterRemoteChange = () => {
        if (!ctx.refreshDashboard) return;
        Promise.resolve(ctx.refreshDashboard()).then(refreshed => {
            if (refreshed !== false && currentTab.value === 'dashboard' && ctx.initDashboardCharts) return ctx.initDashboardCharts();
            return null;
        }).catch(error => console.warn(`${currentDafLabel()} 遠端變更畫面同步失敗`, error));
    };
    const applyDafRemoteDeletion = id => {
        if (!id) return;
        const hadStats = Object.keys(dafStatsResults.value || {}).length > 0;
        const deletedBatch = dafSummaryBatches.value.find(batch => batch.id === id) || dafBatches.value.find(batch => batch.id === id);
        const deletedLine = deletedBatch?.line || [...dafStatsRawRowsCache.entries()].find(([, cached]) => cached.rows.some(row => row.batchId === id))?.[0] || currentDafLine();
        dafSummaryBatches.value = dafSummaryBatches.value.filter(batch => batch.id !== id);
        dafBatches.value = dafBatches.value.filter(batch => batch.id !== id);
        for (const [line, cached] of dafStatsRawRowsCache) {
            dafStatsRawRowsCache.set(line, { ...cached, rows: cached.rows.filter(row => row.batchId !== id) });
        }
        clearDafProcessDerivedState(deletedLine, { preserveStatsRaw: true });
        if (hadStats && currentDafLine() === deletedLine) {
            const result = buildDafStats(deletedLine);
            dafStatsResults.value = { ...dafStatsResults.value, [deletedLine]: result };
            dafStatsResult.value = result;
        }
        dafLastUpload.value = dafBatches.value[0] || dafSummaryBatches.value[0] || null;
        refreshDafViewsAfterRemoteChange();
    };
    let dafRemoteSyncTimer = null;
    let dafUploadInProgress = false;
    let dafRemoteRefreshQueued = false;
    const scheduleDafRemoteRefresh = () => {
        if (dafUploadInProgress) {
            dafRemoteRefreshQueued = true;
            return;
        }
        clearTimeout(dafRemoteSyncTimer);
        dafRemoteSyncTimer = setTimeout(async () => {
            dafRemoteSyncTimer = null;
            if (!isDafLikeLine()) return;
            try { await loadDafData({ background: true, force: true }); }
            catch (error) { console.warn(`${currentDafLabel()} 遠端變更資料同步失敗`, error); }
        }, 400);
    };
    const subscribeDafRemoteChanges = () => {
        if (!_supabase?.channel || dafRemoteChangeChannel) return;
        dafRemoteChangeChannel = _supabase.channel('production-daf-log-sync')
            .on('postgres_changes', { event: '*', schema: 'public', table: REMOTE_TABLE }, payload => {
                const line = payload.new?.line || payload.old?.line;
                if (payload.new?.id === SHARED_STATS_STATE_ID || payload.old?.id === SHARED_STATS_STATE_ID || line === SHARED_STATS_STATE_LINE) {
                    const stateId = payload.new?.id || payload.old?.id || '';
                    const stateLine = stateId.startsWith(`${SHARED_STATS_STATE_ID}:`) ? stateId.slice(SHARED_STATS_STATE_ID.length + 1).split(':')[0] : '';
                    if (currentTab.value === 'stats' && isUnifiedTestLine() && (!stateLine || stateLine === currentDafLine())) {
                        if (dafStatsLoading.value) dafSharedStatsForceQueued = true;
                        else void loadSharedDafStatsState({ force: true });
                    }
                    return;
                }
                // 上傳中的新增／刪除可能改變摘要，但不可讓 Realtime 事件清除上傳去重所需明細。
                // 上傳完成後會以 Supabase 最新狀態做一次刷新。
                if (dafUploadInProgress) {
                    dafRemoteRefreshQueued = true;
                    return;
                }
                if (payload.eventType === 'DELETE') {
                    // DELETE 的 old payload 可能只包含主鍵；id 在五個製程間全域唯一，因此直接同步移除。
                    applyDafRemoteDeletion(payload.old?.id);
                    // 即使 DELETE 沒有帶 line，也要強制從 Supabase 重建清單，確保同檔名五站批次全部同步移除。
                    scheduleDafRemoteRefresh();
                    return;
                }
                if (!TEST_PROCESS_IDS.includes(line)) return;
                scheduleDafRemoteRefresh();
            })
            .subscribe(status => {
                if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') console.warn('測試製程遠端同步連線失敗');
            });
    };
    let dafLastVisibilityRefreshAt = 0;
    const refreshDafOnVisibility = () => {
        if (document.hidden || !isDafLikeLine()) return;
        const now = Date.now();
        if (now - dafLastVisibilityRefreshAt < 5000) return;
        dafLastVisibilityRefreshAt = now;
        void loadDafData({ background: true, force: true });
    };
    window.addEventListener('focus', refreshDafOnVisibility);
    document.addEventListener('visibilitychange', refreshDafOnVisibility);

    let allRecordsCacheSource = null;
    let allRecordsCacheRows = [];
    const buildSummaryFallbackRecords = batch => {
        const inputCount = Math.max(0, Number(batch.inputCount) || 0);
        const goodCount = Math.min(inputCount, Math.max(0, Number(batch.goodCount) || 0));
        const failCount = Math.min(inputCount - goodCount, Math.max(0, Number(batch.failCount) || 0));
        const unknownCount = Math.max(0, (Number(batch.rowCount) || 0) - inputCount);
        const date = batch.dateStart || '';
        const unknownStatus = String(batch.unknownStatusText || '未分類狀態').split('、')[0] || '未分類狀態';
        return [
            { status: 'GOOD', quantity: goodCount },
            { status: 'FAIL', quantity: failCount },
            { status: unknownStatus, quantity: unknownCount }
        ].filter(item => item.quantity > 0).map(({ status, quantity }, index) => ({
                workOrder: batch.workOrder || '未識別工單', productCode: batch.productCode || '',
                dedupKey: '', dedupTime: null, date, quantity,
                defect: status === 'FAIL' ? defaultDafDefect(batch.line || currentDafLine()) : '', status,
                model: normalizeModelName(batch.modelName), sourceFormat: batch.sourceFormat || LEGACY_SOURCE_FORMAT,
                machine: '', inputIncluded: ['GOOD', 'FAIL'].includes(status), isDefect: status === 'FAIL', raw: []
            }));
    };
    const allRecords = () => {
        if (allRecordsCacheSource !== dafBatches.value) {
            allRecordsCacheSource = dafBatches.value;
            allRecordsCacheRows = dafBatches.value.flatMap(batch => {
                const records = Array.isArray(batch.records) && batch.records.length ? batch.records : buildSummaryFallbackRecords(batch);
                return records.map(record => ({ ...record, processLine: batch.line || 'DAF', fileName: batch.fileName, batchId: batch.id }));
            });
        }
        return allRecordsCacheRows;
    };
    let dafDateIndexSource = null;
    let dafDateIndexProcess = '';
    let dafRowsByDate = new Map();
    let dafInputCountByDate = new Map();
    const ensureDafDateIndex = () => {
        if (dafDateIndexSource === dafBatches.value && dafDateIndexProcess === currentDafLine()) return;
        dafDateIndexSource = dafBatches.value;
        dafDateIndexProcess = currentDafLine();
        dafRowsByDate = new Map();
        dafInputCountByDate = new Map();
        allRecords().filter(row => row.processLine === currentDafLine()).forEach(row => {
            if (!row.date) return;
            if (!dafRowsByDate.has(row.date)) dafRowsByDate.set(row.date, []);
            dafRowsByDate.get(row.date).push(row);
            if (row.inputIncluded) dafInputCountByDate.set(row.date, (dafInputCountByDate.get(row.date) || 0) + dafRecordQuantity(row));
        });
    };
    const getDafRowsForDate = date => {
        ensureDafDateIndex();
        return dafRowsByDate.get(date) || [];
    };
    const dafBatchesByDate = computed(() => {
        const groups = {};
        const detailedBatches = dafBatches.value.filter(batch => (batch.line || 'DAF') === currentDafLine());
        const detailById = new Map(detailedBatches.map(batch => [batch.id, batch]));
        // 完整索引決定清單；明細只能補充同一批次，不能取代整份索引。
        const batches = summaryBatchesForCurrentLine().map(batch => detailById.get(batch.id) || batch);
        batches.forEach(batch => {
            const records = batch.records || [];
            if (!records.length) {
                // 首屏先用共用摘要顯示檔案與投入／良品／不良；完整 records 載入後會自動替換成精確每日明細。
                const date = summaryBatchDates(batch)[0] || batch.dateStart || '未識別日期';
                const group = groups[date] || (groups[date] = { date, files: [], input: 0, good: 0, defects: 0 });
                group.input += Number(batch.inputCount) || 0;
                group.good += Number(batch.goodCount) || 0;
                group.defects += Number(batch.failCount) || 0;
                group.files.push({
                    ...batch,
                    key: `${batch.id}_${date}`,
                    dateRecords: [],
                    machines: [],
                    dateInput: Number(batch.inputCount) || 0,
                    dateGood: Number(batch.goodCount) || 0,
                    dateDefects: Number(batch.failCount) || 0
                });
                return;
            }
            const dates = [...new Set(records.map(record => record.date).filter(Boolean))];
            if (!dates.length) dates.push(batch.dateStart || '未識別日期');
            dates.forEach(date => {
                const dateRecords = records.filter(record => record.date === date);
                const inputRecords = dateRecords.filter(record => record.inputIncluded);
                const group = groups[date] || (groups[date] = { date, files: [], input: 0, good: 0, defects: 0 });
                const dateInput = inputRecords.reduce((sum, record) => sum + dafRecordQuantity(record), 0);
                const dateGood = inputRecords.filter(record => record.status === 'GOOD').reduce((sum, record) => sum + dafRecordQuantity(record), 0);
                const dateDefects = inputRecords.filter(record => record.status === 'FAIL').reduce((sum, record) => sum + dafRecordQuantity(record), 0);
                group.input += dateInput;
                group.good += dateGood;
                group.defects += dateDefects;
                group.files.push({
                    ...batch,
                    key: `${batch.id}_${date}`,
                    dateRecords,
                    machines: [...new Set(dateRecords.map(record => record.machine).filter(Boolean))],
                    dateInput,
                    dateGood,
                    dateDefects
                });
            });
        });
        return Object.values(groups).sort((a, b) => String(b.date).localeCompare(String(a.date)));
    });
    const dafModelOptions = computed(() => [...new Set([
        ...allRecords().filter(row => row.processLine === currentDafLine()).map(row => normalizeModelName(row.model)),
        ...(!dafStatsResult.value?.summaryOnly ? (dafStatsResult.value?.byModel || []).map(row => normalizeModelName(row.name)) : []),
        ...(data?.value?.models || []).map(model => normalizeModelName(model.name)),
        ...Object.values(dafModelMappings.value).map(normalizeModelName),
        ...Object.values(MODEL_MAPPING).map(normalizeModelName)
    ].filter(model => model && model !== '未識別機種'))].sort((a, b) => a.localeCompare(b, 'zh-Hant')));
    const dafWorkOrderOptions = computed(() => [...new Set([
        ...allRecords().filter(row => row.processLine === currentDafLine()).map(row => row.workOrder),
        ...(!dafStatsResult.value?.summaryOnly ? (dafStatsResult.value?.byWorkOrder || []).map(row => row.workOrder) : [])
    ].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant')));
    const filterRecords = (processLine = currentDafLine(), filter = dafStatsFilter.value) => allRecords().filter(row => row.processLine === processLine).filter(row => {
        if (filter.start && (!row.date || row.date < filter.start)) return false;
        if (filter.end && (!row.date || row.date > filter.end)) return false;
        if (filter.model !== 'all' && row.model !== filter.model) return false;
        if (filter.workOrder !== 'all' && row.workOrder !== filter.workOrder) return false;
        return true;
    });
    const mapRate = (value, base) => base ? (value / base * 100).toFixed(2) : '0.00';
    const buildDafSummary = (rows, processLine = currentDafLine(), includeMachine = true) => {
        const sourceRows = rows || [];
        const inputRows = (rows || []).filter(row => row.inputIncluded);
        const goodRows = inputRows.filter(row => row.status === 'GOOD');
        const failRows = inputRows.filter(row => row.status === 'FAIL');
        const rowQty = dafRecordQuantity;
        const totalQty = values => (values || []).reduce((sum, row) => sum + rowQty(row), 0);
        const matchingQty = (values, predicate) => (values || []).reduce((sum, row) => sum + (predicate(row) ? rowQty(row) : 0), 0);
        const input = totalQty(inputRows);
        const good = totalQty(goodRows);
        const defects = totalQty(failRows);
        const defectMap = {};
        const defectModelMap = {};
        const defectWorkOrderMap = {};
        const modelDefectMap = {};
        const workOrderDefectMap = {};
        const modelMap = {};
        const workOrderMap = {};
        const dayMap = {};
        const machineValues = isMachineClassifiedProcess(processLine) && includeMachine && sourceRows.length
            ? [...new Set(sourceRows.map(dafMachineForRecord))]
            : [];
        const machineNames = machineValues.length
            ? [...DAF_MACHINE_LABELS, ...machineValues.filter(name => !DAF_MACHINE_LABELS.includes(name))]
            : [];
        failRows.forEach(row => {
            const defect = row.defect || defaultDafDefect(processLine);
            const model = row.model || '未識別機種';
            const workOrder = row.workOrder || '未識別工單';
            const quantity = rowQty(row);
            defectMap[defect] = (defectMap[defect] || 0) + quantity;
            if (!defectModelMap[defect]) defectModelMap[defect] = {};
            if (!defectWorkOrderMap[defect]) defectWorkOrderMap[defect] = {};
            if (!modelDefectMap[model]) modelDefectMap[model] = {};
            if (!workOrderDefectMap[workOrder]) workOrderDefectMap[workOrder] = {};
            defectModelMap[defect][model] = (defectModelMap[defect][model] || 0) + quantity;
            defectWorkOrderMap[defect][workOrder] = (defectWorkOrderMap[defect][workOrder] || 0) + quantity;
            modelDefectMap[model][defect] = (modelDefectMap[model][defect] || 0) + quantity;
            workOrderDefectMap[workOrder][defect] = (workOrderDefectMap[workOrder][defect] || 0) + quantity;
        });
        inputRows.forEach(row => {
            const model = row.model || '未識別機種';
            const workOrder = row.workOrder || '未識別工單';
            const quantity = rowQty(row);
            if (!modelMap[model]) modelMap[model] = { input: 0, good: 0, defects: 0, byWorkOrder: {} };
            if (!workOrderMap[workOrder]) workOrderMap[workOrder] = { models: new Set(), input: 0, good: 0, defects: 0, byModel: {} };
            modelMap[model].input += quantity;
            workOrderMap[workOrder].input += quantity;
            workOrderMap[workOrder].models.add(model);
            modelMap[model].byWorkOrder[workOrder] = (modelMap[model].byWorkOrder[workOrder] || 0) + quantity;
            workOrderMap[workOrder].byModel[model] = (workOrderMap[workOrder].byModel[model] || 0) + quantity;
            if (row.status === 'GOOD') { modelMap[model].good += quantity; workOrderMap[workOrder].good += quantity; }
            if (row.status === 'FAIL') { modelMap[model].defects += quantity; workOrderMap[workOrder].defects += quantity; }
            if (row.date) {
                if (!dayMap[row.date]) dayMap[row.date] = { date: row.date, input: 0, good: 0, defects: 0, byType: {} };
                dayMap[row.date].input += quantity;
                if (row.status === 'GOOD') dayMap[row.date].good += quantity;
                if (row.status === 'FAIL') { dayMap[row.date].defects += quantity; const defect = row.defect || defaultDafDefect(processLine); dayMap[row.date].byType[defect] = (dayMap[row.date].byType[defect] || 0) + quantity; }
            }
        });
        const detailRows = map => Object.entries(map || {}).map(([name, qty]) => ({ name, qty, ratio: mapRate(qty, Object.values(map).reduce((sum, value) => sum + value, 0)) })).sort((a, b) => b.qty - a.qty);
        const byType = Object.entries(defectMap).map(([name, qty]) => ({
            name, qty, inputRatio: mapRate(qty, input), ratio: mapRate(qty, defects),
            byModel: detailRows(defectModelMap[name]),
            byWorkOrder: detailRows(defectWorkOrderMap[name]),
            byMachine: machineNames.map(machine => {
                const machineQty = matchingQty(failRows, row => dafMachineForRecord(row) === machine && (row.defect || defaultDafDefect(processLine)) === name);
                return { name: machine, qty: machineQty, ratio: mapRate(machineQty, qty) };
            })
        })).sort((a, b) => b.qty - a.qty);
        const byModel = Object.entries(modelMap).map(([name, value]) => ({
            name, input: value.input, good: value.good, defects: value.defects,
            yieldRate: mapRate(value.good, value.input), defectRate: mapRate(value.defects, value.input), ratio: mapRate(value.defects, defects),
            byType: detailRows(modelDefectMap[name]), byWorkOrder: detailRows(value.byWorkOrder),
            byMachine: machineNames.map(machine => {
                const machineRows = inputRows.filter(row => dafMachineForRecord(row) === machine && (row.model || '未識別機種') === name);
                const machineInput = totalQty(machineRows);
                const machineGood = matchingQty(machineRows, row => row.status === 'GOOD');
                const machineDefects = matchingQty(machineRows, row => row.status === 'FAIL');
                return { name: machine, input: machineInput, good: machineGood, defects: machineDefects, yieldRate: mapRate(machineGood, machineInput), defectRate: mapRate(machineDefects, machineInput), ratio: mapRate(machineDefects, value.defects) };
            })
        })).sort((a, b) => b.defects - a.defects || b.input - a.input);
        const byWorkOrder = Object.entries(workOrderMap).map(([workOrder, value]) => ({
            workOrder, name: workOrder, model: [...value.models].join(' / '), input: value.input, good: value.good, defects: value.defects,
            yieldRate: mapRate(value.good, value.input), defectRate: mapRate(value.defects, value.input), ratio: mapRate(value.defects, defects),
            byType: detailRows(workOrderDefectMap[workOrder]), byModel: detailRows(value.byModel),
            byMachine: machineNames.map(machine => {
                const machineRows = inputRows.filter(row => dafMachineForRecord(row) === machine && (row.workOrder || '未識別工單') === workOrder);
                const machineInput = totalQty(machineRows);
                const machineGood = matchingQty(machineRows, row => row.status === 'GOOD');
                const machineDefects = matchingQty(machineRows, row => row.status === 'FAIL');
                return { name: machine, workOrder, input: machineInput, good: machineGood, defects: machineDefects, yieldRate: mapRate(machineGood, machineInput), defectRate: mapRate(machineDefects, machineInput), ratio: mapRate(machineDefects, value.defects) };
            })
        })).sort((a, b) => b.defects - a.defects || b.input - a.input);
        const daily = Object.values(dayMap).sort((a, b) => a.date.localeCompare(b.date)).map(day => ({
            ...day,
            total: day.input,
            yieldRate: mapRate(day.good, day.input),
            defectRate: mapRate(day.defects, day.input),
            byMachine: machineNames.map(machine => {
                const machineRows = inputRows.filter(row => row.date === day.date && dafMachineForRecord(row) === machine);
                const machineInput = totalQty(machineRows);
                const machineGood = matchingQty(machineRows, row => row.status === 'GOOD');
                const machineDefects = matchingQty(machineRows, row => row.status === 'FAIL');
                return { name: machine, input: machineInput, good: machineGood, defects: machineDefects, yieldRate: mapRate(machineGood, machineInput), defectRate: mapRate(machineDefects, machineInput) };
            })
        }));
        const byMachine = machineNames.map(machine => {
            const machineResult = buildDafSummary(sourceRows.filter(row => dafMachineForRecord(row) === machine), processLine, false);
            const { rows: _machineRows, ...summary } = machineResult;
            return {
                name: machine,
                input: machineResult.totalInput,
                good: machineResult.totalGood,
                defects: machineResult.totalDefects,
                yieldRate: machineResult.yieldRate,
                defectRate: machineResult.defectRate,
                ...summary
            };
        });
        const unknownStatuses = [...new Set((rows || []).map(row => row.status).filter(status => status && !['GOOD', 'FAIL'].includes(status)))];
        const unknownStatusCount = matchingQty(sourceRows, row => row.status && !['GOOD', 'FAIL'].includes(row.status));
        const result = {
            totalInput: input, totalGood: good, totalDefects: defects,
            yieldRate: mapRate(good, input), defectRate: mapRate(defects, input),
            unknownStatusCount,
            unknownStatusText: unknownStatuses.join('、') || '無',
            totalDays: daily.length, totalRows: totalQty(sourceRows), sourceFiles: [...new Set((rows || []).map(row => row.fileName).filter(Boolean))],
            byType, byModel, byWorkOrder, byMachine, daily, rows: rows || []
        };
        return result;
    };
    const dafRowMatchesStatsFilter = (row, filter) => {
        if (filter.start && (!row.date || row.date < filter.start)) return false;
        if (filter.end && (!row.date || row.date > filter.end)) return false;
        if (filter.model !== 'all' && row.model !== filter.model) return false;
        if (filter.workOrder !== 'all' && row.workOrder !== filter.workOrder) return false;
        return true;
    };
    const buildDafStats = (processLine = currentDafLine(), filter = dafStatsFilter.value) => {
        const cached = dafStatsRawRowsCache.get(processLine);
        const requestedRange = dafStatsRangeInfo(filter);
        const rows = cached && dafStatsRangeContains(cached.filter, requestedRange)
            ? cached.rows.filter(row => dafRowMatchesStatsFilter(row, filter))
            : filterRecords(processLine, filter);
        return buildDafSummary(rows, processLine);
    };
    const buildDafStatsFromCachedEntry = (processLine, filter, entry) => {
        if (entry?.summaryOnly) return null;
        const cachedResult = entry?.results?.[processLine];
        if (!cachedResult || cachedResult.sharedSnapshot || !Array.isArray(cachedResult.rows)) return null;
        return buildDafSummary(cachedResult.rows.filter(row => dafRowMatchesStatsFilter(row, filter)), processLine);
    };
    const dafStatsRangeKey = (filter = dafStatsFilter.value) => [
        filter.start || '', filter.end || '', filter.model || 'all', filter.workOrder || 'all'
    ].join('|');
    const dafStatsRangeInfo = (filter = dafStatsFilter.value) => ({
        start: filter.start || '', end: filter.end || '', model: filter.model || 'all', workOrder: filter.workOrder || 'all'
    });
    const dafStatsRangeContains = (source, target) => {
        if (!source) return false;
        const sourceModel = source.model || 'all';
        const sourceWorkOrder = source.workOrder || 'all';
        const targetModel = target.model || 'all';
        const targetWorkOrder = target.workOrder || 'all';
        if ((sourceModel !== 'all' && sourceModel !== targetModel) || (sourceWorkOrder !== 'all' && sourceWorkOrder !== targetWorkOrder)) return false;
        const startCovered = !source.start || (target.start && source.start <= target.start);
        const endCovered = !source.end || (target.end && source.end >= target.end);
        return startCovered && endCovered;
    };
    const dafSummaryBatchCoversRange = (batch, filter) => {
        if (Number(batch.inputCount) <= 0 && Number(batch.unknownStatusCount) <= 0) return false;
        const batchStart = batch.dateStart || '';
        const batchEnd = batch.dateEnd || batchStart;
        if (filter.start && batchEnd && batchEnd < filter.start) return false;
        if (filter.end && batchStart && batchStart > filter.end) return false;
        return true;
    };
    const dafSummaryHasDataForRange = (line, filter) => dafSummaryBatches.value.some(batch =>
        (batch.line || 'DAF') === line && dafSummaryBatchCoversRange(batch, filter)
    );
    const sharedDafEntryNeedsRefresh = (entry, line, filter) => {
        if (!entry?.results?.[line] || entry.results[line].summaryOnly) return true;
        if (!isWeightedStatsSnapshot(entry?.snapshot?.kind)) return true;
        if (line === 'FT1' && entry.snapshot.machineClassificationVersion !== DAF_MACHINE_CLASSIFICATION_VERSION) return true;
        const result = entry.results?.[line];
        return Boolean(result && (result.summaryOnly || (!result.sourceFiles?.length && dafSummaryHasDataForRange(line, filter))));
    };
    let dafDashboardCacheSource = null;
    let dafDashboardSummaryCacheSource = null;
    const dafDashboardCache = new Map();
    const summaryBatchesForCurrentLine = () => dafSummaryBatches.value.filter(batch => (batch.line || 'DAF') === currentDafLine());
    const dafVisibleBatchCount = computed(() => summaryBatchesForCurrentLine().length);
    const hasDafDetailedRecords = () => dafBatches.value.some(batch => (batch.line || 'DAF') === currentDafLine() && Array.isArray(batch.records) && batch.records.length);
    const summaryBatchDates = batch => {
        const start = batch.dateStart || '';
        const end = batch.dateEnd || start;
        if (!start) return [];
        if (start === end) return [start];
        // 舊批次可能跨日但沒有每日摘要；日期仍列入選擇器，精確不良明細由統計明細載入。
        return [...new Set([start, end])];
    };
    const getDafUploadedDates = (limit = 14) => {
        ensureDafDateIndex();
        const detailedDates = [...dafInputCountByDate.keys()].filter(date => dafInputCountByDate.get(date) > 0);
        const summaryDates = summaryBatchesForCurrentLine().flatMap(summaryBatchDates);
        return [...new Set([...summaryDates, ...detailedDates])].sort().slice(-limit);
    };
    const buildDafSummaryFromRemote = date => {
        const batches = summaryBatchesForCurrentLine().filter(batch => {
            const dates = summaryBatchDates(batch);
            return dates.includes(date) && ((batch.dateStart || '') === (batch.dateEnd || batch.dateStart || '') || date === batch.dateStart);
        });
        const totalInput = batches.reduce((sum, batch) => sum + (Number(batch.inputCount) || 0), 0);
        const totalGood = batches.reduce((sum, batch) => sum + (Number(batch.goodCount) || 0), 0);
        const totalDefects = batches.reduce((sum, batch) => sum + (Number(batch.failCount) || 0), 0);
        const modelMap = new Map();
        const workOrderMap = new Map();
        batches.forEach(batch => {
            const model = batch.modelName || '未識別機種';
            const workOrder = batch.workOrder || '未識別工單';
            const modelRow = modelMap.get(model) || { name: model, input: 0, good: 0, defects: 0, byWorkOrder: [] };
            modelRow.input += Number(batch.inputCount) || 0;
            modelRow.good += Number(batch.goodCount) || 0;
            modelRow.defects += Number(batch.failCount) || 0;
            modelMap.set(model, modelRow);
            const workOrderRow = workOrderMap.get(workOrder) || { name: workOrder, workOrder, model, input: 0, good: 0, defects: 0, byModel: [] };
            workOrderRow.input += Number(batch.inputCount) || 0;
            workOrderRow.good += Number(batch.goodCount) || 0;
            workOrderRow.defects += Number(batch.failCount) || 0;
            workOrderMap.set(workOrder, workOrderRow);
        });
        const byModel = [...modelMap.values()].map(row => ({ ...row, qty: row.input, yieldRate: mapRate(row.good, row.input), defectRate: mapRate(row.defects, row.input), ratio: mapRate(row.defects, totalDefects), byType: [] })).sort((a, b) => b.input - a.input);
        const byWorkOrder = [...workOrderMap.values()].map(row => ({ ...row, qty: row.input, yieldRate: mapRate(row.good, row.input), defectRate: mapRate(row.defects, row.input), ratio: mapRate(row.defects, totalDefects), byType: [] })).sort((a, b) => b.input - a.input);
        return {
            date, totalInput, totalGood, totalDefects,
            yieldRate: mapRate(totalGood, totalInput), defectRate: mapRate(totalDefects, totalInput),
            unknownStatusCount: batches.reduce((sum, batch) => sum + (Number(batch.unknownStatusCount) || 0), 0), unknownStatusText: '摘要未保存不良原因細項',
            totalDays: batches.length ? 1 : 0, totalRows: batches.reduce((sum, batch) => sum + (Number(batch.rowCount) || 0), 0),
            sourceFiles: [...new Set(batches.map(batch => batch.fileName).filter(Boolean))], byType: [], byModel, byWorkOrder, daily: [], rows: [], summaryOnly: true
        };
    };
    const getDafDashboardForDate = date => {
        if (dafDashboardCacheSource !== dafBatches.value || dafDashboardSummaryCacheSource !== dafSummaryBatches.value) {
            dafDashboardCacheSource = dafBatches.value;
            dafDashboardSummaryCacheSource = dafSummaryBatches.value;
            dafDashboardCache.clear();
        }
        if (dafDashboardCache.has(date)) return dafDashboardCache.get(date);
        const hasLoadedDate = dafDetailRangeLoaded(currentDafLine(), date, date);
        const result = hasLoadedDate
            ? { ...buildDafSummary(getDafRowsForDate(date)), date }
            : buildDafSummaryFromRemote(date);
        dafDashboardCache.set(date, result);
        return result;
    };
    const isDafDashboardDetailsLoaded = date => dafDetailRangeLoaded(currentDafLine(), date, date);
    const ensureDafDashboardDetails = (date, { force = false } = {}) => ensureDafProcessDetails(currentDafLine(), { start: date, end: date, force });
    const dafQuickRange = (mode, offset) => {
        const now = new Date(`${window.getTaiwanDate()}T00:00:00`);
        if (mode === 'day') {
            const date = new Date(now); date.setDate(date.getDate() + offset);
            return { start: date, end: date };
        }
        if (mode === 'week') {
            const start = new Date(now);
            start.setDate(start.getDate() - start.getDay() + offset * 7);
            const end = new Date(start); end.setDate(end.getDate() + 6);
            return { start, end };
        }
        const start = new Date(now.getFullYear(), now.getMonth() + offset, 1);
        const end = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0);
        return { start, end };
    };
    const dafQuickDate = value => {
        if (!value) return null;
        const date = new Date(`${value}T00:00:00`);
        return Number.isNaN(date.getTime()) ? null : date;
    };
    const dafQuickWeekStart = date => {
        const start = new Date(date);
        start.setHours(0, 0, 0, 0);
        start.setDate(start.getDate() - start.getDay());
        return start;
    };
    const getDafQuickAnchorDate = () => {
        const today = dafQuickDate(window.getTaiwanDate()) || new Date();
        const filterStart = dafQuickDate(dafStatsFilter.value.start);
        const filterEnd = dafQuickDate(dafStatsFilter.value.end);
        const availableDates = (dafStatsResult.value?.daily || [])
            .map(day => dafQuickDate(day.date))
            .filter(date => date && (!filterStart || date >= filterStart) && (!filterEnd || date <= filterEnd))
            .sort((a, b) => a - b);
        const pastAvailableDate = availableDates.filter(date => date <= today).pop();
        if (pastAvailableDate) return pastAvailableDate;
        if (availableDates[0]) return availableDates[0];
        if (filterStart && filterEnd && today >= filterStart && today <= filterEnd) return today;
        return filterStart || today;
    };
    const getDafQuickOffset = mode => {
        const today = dafQuickDate(window.getTaiwanDate()) || new Date();
        const anchor = getDafQuickAnchorDate();
        if (mode === 'day') return Math.round((anchor - today) / 86400000);
        if (mode === 'week') return Math.round((dafQuickWeekStart(anchor) - dafQuickWeekStart(today)) / 604800000);
        return (anchor.getFullYear() - today.getFullYear()) * 12 + anchor.getMonth() - today.getMonth();
    };
    const dafQuickLabel = computed(() => {
        if (!dafQuickMode.value) return '';
        const { start, end } = dafQuickRange(dafQuickMode.value, dafQuickOffset.value);
        if (dafQuickMode.value === 'day') return `${fmtDate(start)} (週${['日', '一', '二', '三', '四', '五', '六'][start.getDay()]})`;
        if (dafQuickMode.value === 'week') return `${fmtDate(start)} ~ ${fmtDate(end)}`;
        return `${start.getFullYear()} 年 ${start.getMonth() + 1} 月`;
    });
    const dafQuickRelative = computed(() => {
        if (!dafQuickMode.value) return '';
        const offset = dafQuickOffset.value;
        const unit = { day: '日', week: '週', month: '月' }[dafQuickMode.value];
        if (offset === 0) return `本${unit}`;
        if (offset === -1) return `上一${unit}`;
        if (offset === 1) return `下一${unit}`;
        return offset < 0 ? `${Math.abs(offset)} ${unit}前` : `${offset} ${unit}後`;
    });
    const activateDafCachedStats = (filter = dafStatsFilter.value) => {
        const rangeKey = dafStatsRangeKey(filter);
        const requestedRange = dafStatsRangeInfo(filter);
        const exactEntry = dafStatsRangeCache.get(rangeKey);
        const processLines = [currentDafLine()];
        const reusableEntry = [exactEntry, ...dafStatsRangeCache.values()]
            .filter(Boolean)
            .find(entry => !entry.summaryOnly && dafStatsRangeContains(entry.filter, requestedRange) && !processLines.some(line => sharedDafEntryNeedsRefresh(entry, line, requestedRange)));
        if (!reusableEntry) {
            dafStatsResults.value = {};
            dafStatsResult.value = null;
            return false;
        }
        const nextResults = {};
        const snapshot = reusableEntry.snapshot || dafSharedStatsSnapshot;
        processLines.forEach(line => {
            nextResults[line] = buildDafStatsFromCachedEntry(line, filter, reusableEntry)
                || (exactEntry?.results?.[line]
                || sharedDafSnapshotResult(line, filter, snapshot)
                || buildDafStats(line, filter));
        });
        dafStatsResults.value = nextResults;
        dafStatsResult.value = nextResults[currentDafLine()] || null;
        if (!exactEntry) {
            dafStatsRangeCache.set(rangeKey, { ...reusableEntry, filter: requestedRange, results: { ...(exactEntry?.results || {}), ...nextResults }, snapshot });
        }
        return true;
    };
    const applyDafQuick = async () => {
        if (!dafQuickMode.value) return;
        const { start, end } = dafQuickRange(dafQuickMode.value, dafQuickOffset.value);
        applyingDafQuick = true;
        dafStatsFilter.value.start = fmtDate(start);
        dafStatsFilter.value.end = fmtDate(end);
        await Vue.nextTick();
        applyingDafQuick = false;
        // 已載入的大區間可直接在本機切換日／週／月，不重抓遠端完整 LOG。
        activateDafCachedStats();
    };
    const setDafQuickMode = mode => {
        dafQuickMode.value = mode;
        // 從大區間切換到小區間時，沿用目前已載入且有資料的日期，避免被重設到無資料的今天。
        dafQuickOffset.value = getDafQuickOffset(mode);
        applyDafQuick();
    };
    const shiftDafQuick = delta => {
        if (!dafQuickMode.value) return;
        dafQuickOffset.value += delta;
        applyDafQuick();
    };
    const calculateDafStatsInternal = async (showToast = true, { refreshRemote = false, publishShared = showToast !== false } = {}) => {
        const calculationInteractionVersion = dafStatsInteractionVersion;
        const calculationFilter = dafStatsRangeInfo();
        const calculationQuickMode = dafQuickMode.value;
        const calculationQuickOffset = dafQuickOffset.value;
        if (dafStatsFilter.value.start && dafStatsFilter.value.end && dafStatsFilter.value.start > dafStatsFilter.value.end) {
            toast('開始日期不能晚於結束日期', 'warning');
            return false;
        }
        const rangeKey = dafStatsRangeKey(calculationFilter);
        const requestedRange = calculationFilter;
        const processLines = [currentDafLine()];
        const remoteVersions = await loadDafVersions(refreshRemote);
        if (calculationInteractionVersion !== dafStatsInteractionVersion) return false;
        const cachedEntry = dafStatsRangeCache.get(rangeKey);
        const matchingEntry = cachedEntry || [...dafStatsRangeCache.values()].find(entry => dafStatsRangeContains(entry.filter, requestedRange));
        const versionChanged = Boolean(matchingEntry?.versions && remoteVersions && !sameDafLineVersion(matchingEntry.versions, remoteVersions, processLines));
        const reusableEntry = !refreshRemote
            ? [...dafStatsRangeCache.values()].find(entry => !entry.summaryOnly && dafStatsRangeContains(entry.filter, requestedRange) && (!remoteVersions || !entry.versions || sameDafLineVersion(entry.versions, remoteVersions, processLines)) && !processLines.some(line => sharedDafEntryNeedsRefresh(entry, line, requestedRange)))
            : null;
        if (reusableEntry) {
            const reusedResults = {};
            const snapshot = reusableEntry.snapshot || dafSharedStatsSnapshot;
            processLines.forEach(line => {
                reusedResults[line] = markDafStatsResult(buildDafStatsFromCachedEntry(line, calculationFilter, reusableEntry)
                    || (reusableEntry === cachedEntry && reusableEntry.results?.[line]
                    ? reusableEntry.results[line]
                    : sharedDafSnapshotResult(line, calculationFilter, snapshot) || buildDafStats(line, calculationFilter)));
            });
            if (calculationInteractionVersion !== dafStatsInteractionVersion) return false;
            dafStatsResults.value = reusedResults;
            dafStatsResult.value = reusedResults[currentDafLine()] || null;
            if (reusableEntry !== cachedEntry) dafStatsRangeCache.set(rangeKey, { ...reusableEntry, filter: requestedRange, results: { ...(cachedEntry?.results || {}), ...reusedResults }, snapshot });
            if (publishShared) {
                const sharedSaved = await saveSharedDafStatsState(remoteVersions, calculationFilter, reusedResults, calculationQuickMode, calculationQuickOffset);
                if (!sharedSaved) toast('統計完成，但跨電腦同步狀態保存失敗', 'warning');
            }
            return true;
        }
        dafStatsLoadingCount += 1;
        dafStatsLoading.value = true;
        try {
            const shouldWaitForRemote = !!dafRemoteLoadPromise && !dafRemoteReady.value;
            const wasLoading = loading.value;
            if (shouldWaitForRemote && !wasLoading) loading.value = true;
            if (shouldWaitForRemote) {
                try { await withDafRequestTimeout(dafRemoteLoadPromise, `${currentDafLabel()} 背景摘要`, 3000); } catch (error) { console.warn(`${currentDafLabel()} 統計不等待背景摘要`, error); }
                if (!wasLoading) loading.value = false;
            }
            const processLines = [currentDafLine()];
            const detailRange = { start: calculationFilter.start || '', end: calculationFilter.end || '' };
            // 五站完整 LOG 依序讀取，避免八月大區間同時佔滿 Supabase 連線；摘要仍可先立即顯示。
            const detailLoadPromise = (async () => {
                const results = [];
                for (const line of processLines) {
                    results.push(await ensureDafProcessDetails(line, { ...detailRange, force: refreshRemote || versionChanged, statsOnly: true }));
                }
                return results;
            })();
            const detailResults = await detailLoadPromise;
            const failedLine = processLines.find((line, index) => detailResults[index] === false);
            if (failedLine) {
                if (showToast) toast(`${processLabel(failedLine)} 資料載入失敗，請稍後再試`, 'error');
                return false;
            }
            if (calculationInteractionVersion !== dafStatsInteractionVersion) return false;
            dafDefectDetail.value = { show: false, name: '', qty: 0, byModel: [], byWorkOrder: [], byMachine: [], dailyTrend: [] };
            dafModelDetail.value = { show: false, name: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byMachine: [] };
            dafWorkOrderDetail.value = { show: false, workOrder: '', model: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byModel: [], byMachine: [] };
            const nextResults = {};
            processLines.forEach(line => { nextResults[line] = markDafStatsResult(buildDafStats(line, calculationFilter)); });
            dafStatsResults.value = nextResults;
            const previousEntry = dafStatsRangeCache.get(rangeKey);
            const retainedResults = previousEntry && sameDafLineVersion(previousEntry.versions, remoteVersions, processLines) ? previousEntry.results : {};
            dafStatsRangeCache.set(rangeKey, { filter: requestedRange, versions: remoteVersions, results: { ...retainedResults, ...nextResults } });
            dafStatsResult.value = nextResults[currentDafLine()] || null;
            if (publishShared) {
                // 統計完成前必須確認共用快照已寫入 Supabase，避免關閉頁面後其他電腦讀到空的舊結果。
                const sharedSaved = await saveSharedDafStatsState(remoteVersions, calculationFilter, nextResults, calculationQuickMode, calculationQuickOffset);
                if (!sharedSaved) toast('統計完成，但跨電腦同步狀態保存失敗', 'warning');
            }
            if (showToast) toast(`${currentDafLabel()} 統計完成，共 ${dafStatsResult.value?.sourceFiles.length || 0} 個檔案`);
            return true;
        } catch (error) {
            console.error('測試製程統計載入失敗', error);
            if (showToast) toast('統計資料載入失敗，請重新執行', 'error');
            return false;
        } finally {
            dafStatsLoadingCount = Math.max(0, dafStatsLoadingCount - 1);
            dafStatsLoading.value = dafStatsLoadingCount > 0;
            if (!dafStatsLoading.value) dafStatsLoadingMessage.value = '目前製程統計資料載入中，完成後才可切換製程…';
            if (!dafStatsLoading.value && dafSharedStatsForceQueued && !dafSharedStatsLoadPromise) {
                dafSharedStatsForceQueued = false;
                const queuedApplyFilter = dafSharedStatsQueuedApplyFilter;
                dafSharedStatsQueuedApplyFilter = true;
                queueMicrotask(() => {
                    if (currentTab.value === 'stats' && isUnifiedTestLine()) void loadSharedDafStatsState({ force: true, applyFilter: queuedApplyFilter });
                });
            }
        }
    };
    const calculateDafStats = async (showToast = true, options = {}) => {
        dafStatsInteractionVersion += 1;
        if (dafStatsCalculationPromise) {
            dafStatsCalculationQueued = { showToast, options };
            const running = dafStatsCalculationPromise;
            await running;
            const queued = dafStatsCalculationQueued;
            dafStatsCalculationQueued = null;
            return queued ? calculateDafStats(queued.showToast, queued.options) : true;
        }
        const request = calculateDafStatsInternal(showToast, options);
        dafStatsCalculationPromise = request;
        try {
            return await request;
        } finally {
            if (dafStatsCalculationPromise === request) dafStatsCalculationPromise = null;
        }
    };
    const openDafDefectDetail = name => {
        const displayResult = dafStatsDisplayResult.value;
        const row = (displayResult?.byType || []).find(item => item.name === name);
        dafDefectDetail.value = row
            ? { show: true, name: row.name, qty: row.qty, byModel: row.byModel || [], byWorkOrder: row.byWorkOrder || [], byMachine: row.byMachine || [], dailyTrend: (displayResult?.daily || []).map(day => ({ date: day.date, qty: day.byType?.[row.name] || 0, ratio: day.defects ? ((day.byType?.[row.name] || 0) / day.defects * 100).toFixed(2) : '0.00' })) }
            : { show: false, name: '', qty: 0, byModel: [], byWorkOrder: [], byMachine: [], dailyTrend: [] };
    };
    const closeDafDefectDetail = () => {
        dafDefectDetail.value = { show: false, name: '', qty: 0, byModel: [], byWorkOrder: [], byMachine: [], dailyTrend: [] };
    };
    const openDafModelStatsDetail = name => {
        const row = (dafStatsDisplayResult.value?.byModel || []).find(item => item.name === name);
        dafModelDetail.value = row
            ? { show: true, name: row.name, input: row.input, good: row.good, defects: row.defects, yieldRate: row.yieldRate, byType: row.byType || [], byMachine: row.byMachine || [] }
            : { show: false, name: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byMachine: [] };
    };
    const closeDafModelStatsDetail = () => {
        dafModelDetail.value = { show: false, name: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byMachine: [] };
    };
    const openDafWorkOrderStatsDetail = workOrder => {
        const row = (dafStatsDisplayResult.value?.byWorkOrder || []).find(item => item.workOrder === workOrder);
        dafWorkOrderDetail.value = row
            ? { show: true, workOrder: row.workOrder, model: row.model, input: row.input, good: row.good, defects: row.defects, yieldRate: row.yieldRate, byType: row.byType || [], byModel: row.byModel || [], byMachine: row.byMachine || [] }
            : { show: false, workOrder: '', model: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byModel: [], byMachine: [] };
    };
    const closeDafWorkOrderStatsDetail = () => {
        dafWorkOrderDetail.value = { show: false, workOrder: '', model: '', input: 0, good: 0, defects: 0, yieldRate: '0.00', byType: [], byModel: [], byMachine: [] };
    };
    const openDafOutputDetail = () => {
        const result = dafStatsDisplayResult.value;
        if (!result) return;
        dafOutputDetail.value = { show: true, title: `${currentDafLabel()} 產出與良率明細`, subtitle: '顯示目前篩選條件的總投入、良品、不良與良率', result };
    };
    const openDafTrendDetail = day => {
        if (!day) return;
        const result = {
            totalInput: Number(day.input) || 0,
            totalGood: Number(day.good) || 0,
            totalDefects: Number(day.defects) || 0,
            yieldRate: day.yieldRate || '0.00',
            defectRate: day.defectRate || '0.00',
            byMachine: day.byMachine || [],
            byModel: [],
            byWorkOrder: []
        };
        dafOutputDetail.value = { show: true, title: `${currentDafLabel()} ${day.date} 產出與良率明細`, subtitle: '依生產日查看投入、良品、不良與機台分佈', result };
    };
    const closeDafOutputDetail = () => {
        dafOutputDetail.value = { show: false, title: '', subtitle: '', result: null };
    };
    const ensureDafBaseSettings = async batch => {
        const processLine = batch.line || currentDafLine();
        const label = processLabel(processLine);
        const modelNames = [...new Set((batch.records || []).flatMap(record => cleanText(record.model).split('、').map(cleanText).filter(model => model && model !== '未識別機種')))];
        const defectNames = [...new Set((batch.records || []).filter(record => record.isDefect).map(record => cleanText(record.defect)).filter(Boolean))];
        if (!modelNames.length && !defectNames.length) return;
        try {
            const [{ data: existingModels, error: modelReadError }, { data: existingDefects, error: defectReadError }] = await Promise.all([
                _supabase.from('models').select('name').eq('line', processLine),
                _supabase.from('defect_types').select('name').eq('line', processLine)
            ]);
            if (modelReadError || defectReadError) throw modelReadError || defectReadError;
            const modelSet = new Set((existingModels || []).map(row => normalizeText(row.name)));
            const defectSet = new Set((existingDefects || []).map(row => normalizeText(row.name)));
            const missingModels = modelNames.filter(name => !modelSet.has(normalizeText(name)));
            const missingDefects = defectNames.filter(name => !defectSet.has(normalizeText(name)));
            let created = 0;
            for (const name of missingModels) {
                const { error } = await _supabase.from('models').insert({ name, line: processLine });
                if (!error) created++;
            }
            for (const name of missingDefects) {
                const { error } = await _supabase.from('defect_types').insert({ name, line: processLine });
                if (!error) created++;
            }
            if (created && loadBaseData) await loadBaseData();
            if (missingModels.length || missingDefects.length) {
                toast(`${label} 已自動新增基礎設定：機種 ${missingModels.length} 項、不良現象 ${missingDefects.length} 項`, 'info');
            }
        } catch (error) {
            console.warn(`${label} 基礎設定自動同步失敗`, error);
            toast(`${label} 檔案已分析，但基礎設定自動新增失敗`, 'warning');
        }
    };
    const recordDafUploadFailure = (queue, fileName, stage, reason, line = '') => {
        const error = reason && typeof reason === 'object' ? reason : null;
        const diagnostic = error?.uploadDiagnostic || null;
        const message = String(error?.message || reason || '系統未提供錯誤訊息').trim();
        const stringifyField = value => {
            if (value == null || value === '') return '';
            if (typeof value === 'string') return value;
            try { return JSON.stringify(value); } catch (e) { return String(value); }
        };
        const detail = {
            fileName: String(fileName || '未識別檔案'),
            process: (line || diagnostic?.line) ? processLabel(line || diagnostic.line) : '檔案處理',
            stage: String(diagnostic?.phase || stage || '上傳處理'),
            message,
            code: String(error?.code || error?.status || ''),
            details: stringifyField(error?.details),
            hint: stringifyField(error?.hint),
            diagnostic
        };
        queue.failureDetails ||= [];
        queue.failureDetails.push(detail);
        queue.failed.push(`${detail.fileName}${line ? `（${detail.process}）` : ''}：${detail.stage}：${detail.message}`);
    };
    const openDafUploadErrorDetail = () => {
        const items = dafUploadSummary.value.failureDetails || [];
        if (items.length) dafUploadErrorDetail.value = { show: true, items };
    };
    const closeDafUploadErrorDetail = () => {
        dafUploadErrorDetail.value = { show: false, items: [] };
    };
    const finishDafUploadQueue = async queue => {
        queue.finished = true;
        dafUploadSummary.value = {
            files: queue.success, rows: queue.rows, duplicates: queue.duplicates,
            referenceRows: queue.referenceRows || 0, failed: queue.failed,
            failureDetails: queue.failureDetails || []
        };
        const referenceText = queue.referenceRows ? `，保留待比對機台 ${queue.referenceRows.toLocaleString()} 筆` : '';
        if (queue.success) toast(`${currentDafLabel()} 完成 ${queue.success} 個檔案，共 ${queue.rows.toLocaleString()} 列${referenceText}${queue.duplicates ? `，已排除重複 ${queue.duplicates} 列` : ''}${queue.failed.length ? '；有檔案失敗' : ''}`, queue.failed.length ? 'warning' : 'success');
        else toast(`${currentDafLabel()} 檔案全部處理失敗`, 'error');
        if (queue.failureDetails?.length) openDafUploadErrorDetail();
        const shouldRefresh = queue.success || dafRemoteRefreshQueued;
        dafRemoteRefreshQueued = false;
        try {
            // 上傳成功後立即以 Supabase 摘要重新整理；此時明細比對及寫入已完成。
            if (shouldRefresh) {
                await loadDafData({ force: true, allowDuringUpload: true });
            }
        } finally {
            // 最後一次刷新期間若又收到遠端異動，解除鎖定後再補一次摘要同步。
            const refreshAgain = dafRemoteRefreshQueued;
            dafRemoteRefreshQueued = false;
            dafUploadInProgress = false;
            dafUploadProgress.value = { ...dafUploadProgress.value, visible: false };
            if (refreshAgain) await loadDafData({ background: true, force: true });
        }
    };
    const processDafUploadQueue = async queue => {
        if (!(await ensureDafRemoteConnection())) throw new Error(dafRemoteError.value || '共用資料庫連線失敗，未處理此次上傳');
        if (!(await ensureDafModelMappingsReady())) throw new Error('共用機種記憶／辨識規則載入失敗，為避免錯誤分類，本次尚未處理上傳');
        const referenceState = await loadDafMachineReferences();
        const storedMachineReferences = referenceState.error ? new Map() : referenceState.map;
        if (referenceState.error) toast('待比對機台資料讀取失敗，本次僅使用目前檔案內的比對資料', 'warning');
        for (let index = queue.index; index < queue.files.length; index++) {
            const file = queue.files[index];
            queue.currentFile = file.name;
            try {
                setDafUploadProgress(file.name, '讀取檔案並依 A 欄整理資料');
                if (!(await ensureDafRemoteConnection())) {
                    recordDafUploadFailure(queue, file.name, 'Supabase 連線檢查', dafRemoteError.value || '共用資料庫連線失敗，檔案未寫入');
                    continue;
                }
                let batches = await analyzeFile(file, storedMachineReferences);
                if (batches.some(batch => (batch.line || '') === 'FT1')) {
                    const dates = batches.flatMap(batch => [batch.dateStart, batch.dateEnd]).filter(Boolean).sort();
                    // 新檔案已使用同一份機台參照表完成分類；只有目前已載入相同區間的 FT1 明細時，才同步既有本機明細，避免上傳前先重抓整批 LOG。
                    if (dafDetailRangeLoaded('FT1', dates[0] || '', dates[dates.length - 1] || '')) {
                        await syncLoadedDafMachineClassification('FT1', { start: dates[0] || '', end: dates[dates.length - 1] || '' });
                    }
                    const applied = applyDafMachineMapToBatches(batches, collectDafMachineMap());
                    if (applied.changed) {
                        applied.batches.machineReferences = batches.machineReferences;
                        applied.batches.matchedMachineReferenceKeys = batches.matchedMachineReferenceKeys;
                        batches = applied.batches;
                    }
                }
                const machineReferences = batches.machineReferences || [];
                const matchedMachineReferenceKeys = batches.matchedMachineReferenceKeys || [];
                if (!batches.length) {
                    if (machineReferences.length) {
                        let referenceError = null;
                        const savedReferences = await persistDafMachineReferences({ references: machineReferences, matchedKeys: matchedMachineReferenceKeys, storedMap: storedMachineReferences, onError: error => { referenceError = error; } });
                        if (savedReferences) {
                            queue.success++;
                            queue.referenceRows = (queue.referenceRows || 0) + machineReferences.length;
                        } else recordDafUploadFailure(queue, file.name, '待比對機台資料寫入 Supabase', referenceError || '資料庫未確認寫入');
                        continue;
                    }
                    recordDafUploadFailure(queue, file.name, '製程辨識', 'A 欄沒有符合的五個製程，未寫入 Supabase');
                    continue;
                }
                const unknownBatches = batches.filter(batch => batch.unknownProductDetails?.length || batch.unknownProductCodes?.length);
                if (unknownBatches.length) {
                    queue.index = index;
                    pendingDafUpload.value = queue;
                    const items = unknownBatches.flatMap(batch => (batch.unknownProductDetails?.length
                        ? batch.unknownProductDetails
                        : batch.unknownProductCodes.map(code => ({ code, workOrders: [] }))));
                    dafUnknownModelModal.value = { show: true, fileName: file.name, items, currentIndex: 0, selectedModel: '', newModel: '', matchText: '' };
                    toast(`發現 ${items.length} 個未識別機種代號，請先完成歸類`, 'warning');
                    return false;
                }
                let fileSaved = true;
                let dafBatchSaved = false;
                const readyBatches = batches;
                if (await isDafStagedImportReady()) {
                    for (const batch of readyBatches) await ensureDafBaseSettings(batch);
                    try {
                        const result = await uploadDafBatchesStaged(file, readyBatches);
                        queue.rows += result.acceptedCount;
                        queue.duplicates += result.duplicateCount;
                        dafBatchSaved = readyBatches.some(batch => batch.line === 'DAF');
                    } catch (error) {
                        recordDafUploadFailure(queue, file.name, error?.uploadDiagnostic?.phase || '分批上傳／原子發布', error,
                            error?.uploadDiagnostic?.line || '');
                        continue;
                    }
                } else {
                    const batchLines = [...new Set(readyBatches.map(batch => batch.line || currentDafLine()))];
                    const detailResults = [];
                    for (const line of batchLines) {
                        setDafUploadProgress(file.name, `載入${processLabel(line)}既有明細並比對 E 欄`);
                        let error = null;
                        const ok = await ensureDafProcessDetails(line, { force: true, onError: detailError => { error = detailError; } });
                        detailResults.push({ line, ok, error });
                        if (!ok) break;
                    }
                    const failedDetailLines = new Set(detailResults.filter(result => !result.ok).map(result => result.line));
                    for (const result of detailResults.filter(item => failedDetailLines.has(item.line))) {
                        recordDafUploadFailure(queue, file.name, '既有明細載入／重複比對', result.error || 'Supabase 與 Cloudflare 明細載入未完成，檔案未寫入', result.line);
                        fileSaved = false;
                    }
                    if (failedDetailLines.size) continue;
                    for (const batch of readyBatches) await ensureDafBaseSettings(batch);
                    if (readyBatches.length) {
                        let merged;
                        let replacementSnapshot = null;
                        let legacyReplacementStarted = false;
                        try { merged = await mergeDafBatches(readyBatches, { replaceFileName: file.name }); }
                        catch (error) {
                            recordDafUploadFailure(queue, file.name, '資料整理／Supabase 批次寫入', error);
                            continue;
                        }
                        if (merged.atomicUnavailable) {
                            replacementSnapshot = await snapshotDafFileBatches(file.name);
                            if (!replacementSnapshot) {
                                recordDafUploadFailure(queue, file.name, '舊批次備份', dafRemoteError.value || '無法讀取舊資料，已停止覆蓋');
                                continue;
                            }
                            if (!(await replaceDafFileBatches(file.name))) {
                                await restoreDafFileReplacement(replacementSnapshot);
                                recordDafUploadFailure(queue, file.name, '舊批次清除／覆蓋', dafRemoteError.value || '舊資料未能確認清除，已嘗試回復原資料');
                                continue;
                            }
                            legacyReplacementStarted = true;
                            try { merged = await mergeDafBatches(readyBatches); }
                            catch (error) {
                                await restoreDafFileReplacement(replacementSnapshot, readyBatches);
                                recordDafUploadFailure(queue, file.name, 'Supabase 批次寫入', error);
                                continue;
                            }
                        }
                        if (!merged.remoteSaved) {
                            if (legacyReplacementStarted) await restoreDafFileReplacement(replacementSnapshot, readyBatches);
                            recordDafUploadFailure(queue, file.name, 'Supabase 批次寫入', merged.remoteError || '資料庫未確認寫入');
                            continue;
                        }
                        queue.rows += (merged.incomingBatches || []).reduce((sum, batch) => sum + (Number(batch.rowCount) || 0), 0);
                        queue.duplicates += readyBatches.reduce((sum, batch) => sum + (batch.duplicateCount || 0), 0) + merged.duplicateCount;
                        dafBatchSaved = (merged.incomingBatches || []).some(batch => batch.line === 'DAF');
                    }
                }
                const hasDafBatch = readyBatches.some(batch => batch.line === 'DAF');
                if (machineReferences.length || matchedMachineReferenceKeys.length) {
                    if (!hasDafBatch || dafBatchSaved) {
                        const matchedKeys = new Set(matchedMachineReferenceKeys);
                        let referenceError = null;
                        const savedReferences = await persistDafMachineReferences({ references: machineReferences, matchedKeys: matchedMachineReferenceKeys, storedMap: storedMachineReferences, onError: error => { referenceError = error; } });
                        if (!savedReferences) {
                            recordDafUploadFailure(queue, file.name, '待比對機台資料保存到 Supabase', referenceError || '資料庫未確認寫入');
                            fileSaved = false;
                        } else {
                            queue.referenceRows = (queue.referenceRows || 0) + machineReferences.filter(reference => !matchedKeys.has(reference.dedupKey)).length;
                        }
                    }
                }
                if (fileSaved) queue.success++;
            } catch (error) { recordDafUploadFailure(queue, file.name, '檔案解析／同步', error); }
        }
        await finishDafUploadQueue(queue);
        return true;
    };
    const uploadDafFiles = async event => {
        if (dafDeletingFile.value) { event.target.value = ''; return toast('檔案刪除中，請完成後再上傳', 'warning'); }
        const files = [...(event.target.files || [])];
        if (!files.length) return;
        const queue = { files, index: 0, success: 0, rows: 0, duplicates: 0, referenceRows: 0, failed: [], failureDetails: [] };
        dafUploadInProgress = true;
        dafRemoteRefreshQueued = false;
        loading.value = true;
        try { await processDafUploadQueue(queue); }
        catch (error) {
            if (!queue.finished) {
                const affectedFiles = queue.currentFile
                    ? [queue.currentFile]
                    : files.slice(queue.index || 0).map(file => file.name);
                for (const fileName of affectedFiles.length ? affectedFiles : ['上傳作業']) {
                    recordDafUploadFailure(queue, fileName, '上傳初始化／流程', error);
                }
                await finishDafUploadQueue(queue);
            }
        }
        finally {
            loading.value = false;
            if (!pendingDafUpload.value) {
                dafRemoteRefreshQueued = false;
                dafUploadInProgress = false;
            }
            event.target.value = '';
        }
    };
    const captureDafModelRuleText = event => {
        const target = event?.currentTarget;
        if (!target || target.selectionStart === target.selectionEnd) return toast('請先在產品代號中反白要記憶的字串', 'warning');
        dafUnknownModelModal.value = { ...dafUnknownModelModal.value, matchText: target.value.slice(target.selectionStart, target.selectionEnd) };
    };
    const resolveDafUnknownModel = async () => {
        const modal = dafUnknownModelModal.value;
        const current = modal.items[modal.currentIndex];
        const code = current?.code || current;
        const selected = cleanText(modal.selectedModel);
        const created = cleanText(modal.newModel);
        if (selected && created) return toast('請選擇既有機種或新增機種其中一種', 'warning');
        if (!selected && !created) return toast('請選擇既有機種或輸入新的機種名稱', 'warning');
        const modelName = created || selected;
        const rawCode = cleanText(current?.rawCode || code);
        const matchText = SMT_DAF_UPLOAD_UTILS.normalizeMatchText(modal.matchText);
        if (matchText && !SMT_DAF_UPLOAD_UTILS.normalizeMatchText(rawCode).includes(matchText)) {
            return toast('辨識字串必須是目前產品代號中連續存在的文字', 'warning');
        }
        const matchType = matchText ? 'contains' : 'exact';
        const ruleText = matchText || rawCode;
        const competing = SMT_DAF_UPLOAD_UTILS.matchModelRules(rawCode, dafModelMatchRules.value);
        const sameRule = (dafModelMatchRules.value || []).find(rule => rule.matchType === matchType
            && rule.matchText === SMT_DAF_UPLOAD_UTILS.normalizeMatchText(ruleText));
        if (sameRule && sameRule.model !== normalizeModelName(modelName)
            && !window.confirm(`辨識字串「${ruleText}」目前對應 ${sameRule.model}。確定改為 ${normalizeModelName(modelName)}？`)) return;
        if (competing.matches.some(rule => rule.model !== normalizeModelName(modelName) && rule.id !== sameRule?.id)) {
            return toast('此產品代號已符合另一個不同機種的辨識規則，請先處理規則衝突；尚未寫入或繼續上傳', 'error');
        }
        const isLegacyExact = !matchText && !!normalizeDafProductCode(rawCode);
        const saved = isLegacyExact
            ? await saveRemoteModelMapping(rawCode, modelName)
            : await saveDafModelMatchRule(ruleText, modelName, matchType);
        if (!saved) return toast('機種辨識記憶保存失敗，請重試；尚未繼續上傳', 'error');
        if (isLegacyExact) {
            dafModelMappings.value = { ...dafModelMappings.value, [normalizeDafProductCode(rawCode)]: normalizeModelName(modelName) };
            persistModelMappings();
        }
        const nextIndex = modal.items.findIndex((item, index) => index > modal.currentIndex
            && !findDafModelMatch(item?.rawCode || item?.code || item));
        if (nextIndex >= 0) {
            dafUnknownModelModal.value = { ...modal, currentIndex: nextIndex, selectedModel: '', newModel: '', matchText: '' };
            return;
        }
        const queue = pendingDafUpload.value;
        pendingDafUpload.value = null;
        dafUnknownModelModal.value = { show: false, fileName: '', items: [], currentIndex: 0, selectedModel: '', newModel: '', matchText: '' };
        if (!queue) return;
        loading.value = true;
        try { await processDafUploadQueue(queue); }
        finally {
            loading.value = false;
            if (!pendingDafUpload.value) {
                dafRemoteRefreshQueued = false;
                dafUploadInProgress = false;
            }
        }
    };
    const cancelDafUnknownModel = () => {
        pendingDafUpload.value = null;
        dafUnknownModelModal.value = { show: false, fileName: '', items: [], currentIndex: 0, selectedModel: '', newModel: '', matchText: '' };
        dafUploadInProgress = false;
        dafRemoteRefreshQueued = false;
        toast(`已取消此次 ${currentDafLabel()} 上傳`, 'info');
    };
    const dafDeletingFile = ref('');
    const dafDeleteError = ref('');
    const deleteDafBatch = async (id) => {
        if (dafDeletingFile.value) return;
        if (dafUploadInProgress) return toast('檔案上傳中，請完成後再刪除', 'warning');
        const batch = dafBatches.value.find(item => item.id === id) || dafSummaryBatches.value.find(item => item.id === id);
        if (!batch || !confirm(`確定刪除 ${batch.fileName} 的全部五大製程批次？`)) return;
        dafDeletingFile.value = batch.fileName;
        dafDeleteError.value = '';
        let deleted = false;
        try {
            if (!(await deleteRemoteDafFileBatches(batch.fileName))) throw new Error(dafRemoteError.value || '資料庫未確認刪除');
            deleted = true;
            ++dafLoadRequestId; // Ignore summaries requested before the confirmed deletion.
            removeLocalDafFileBatches(batch.fileName);
            TEST_PROCESS_IDS.forEach(clearDafProcessDerivedState);
            const invalidated = await withDafRequestTimeout(invalidateDafSummaryCache(), '刪除後共用快取更新', 10000).catch(() => false);
            // Never repopulate a confirmed deletion from a stale fallback cache.
            await loadDafData({ force: true, authoritative: true });
            if (!dafRemoteReady.value) throw new Error(dafRemoteError.value || '無法讀取刪除後的最新清單');
            if (!invalidated) throw new Error('共用快取失效未確認，其他電腦請重新整理確認最新資料');
            if (isUnifiedTestLine()) await calculateDafStats(false, { refreshRemote: true, publishShared: true });
            toast(`${batch.fileName} 的五大製程批次已刪除`, 'info');
        } catch (error) {
            dafDeleteError.value = `${batch.fileName}：${deleted ? '資料庫已刪除，但畫面同步失敗，請重新整理；' : ''}${error?.message || '刪除失敗，請稍後再試'}`;
            toast(dafDeleteError.value, 'error');
        } finally { dafDeletingFile.value = ''; }
    };

    let reasonChart = null;
    let trendChart = null;
    let defectTrendChart = null;
    const disposeChart = (chart) => { if (chart) chart.dispose(); return null; };
    const renderDafDefectTrendChart = () => {
        Vue.nextTick(() => {
            const el = document.getElementById('dafDefectTrendChart');
            const trend = dafDefectDetail.value?.dailyTrend || [];
            if (!el || !dafDefectDetail.value.show || !trend.length) { defectTrendChart = disposeChart(defectTrendChart); return; }
            if (!defectTrendChart || defectTrendChart.getDom() !== el) { defectTrendChart = disposeChart(defectTrendChart); defectTrendChart = echarts.init(el); }
            const labels = trend.map(row => row.date.slice(5));
            const quantities = trend.map(row => row.qty);
            const ratios = trend.map(row => Number(row.ratio));
            defectTrendChart.setOption({
                tooltip: { trigger: 'axis', formatter: params => `${params[0]?.axisValue || ''}<br/>${params.map(item => `${item.marker}${item.seriesName}: <b>${item.seriesName === '不良比例' ? Number(item.value || 0).toFixed(2) + '%' : Number(item.value || 0).toLocaleString()}</b>`).join('<br/>')}` },
                legend: { data: ['每日發生次數', '不良比例'], top: 8, right: 10, textStyle: { fontSize: 11, color: '#6b7280' } },
                grid: { top: 58, right: 58, bottom: 44, left: 48 },
                xAxis: { type: 'category', data: labels, axisLabel: { fontSize: 10, color: '#9ca3af' }, axisLine: { lineStyle: { color: '#e5e7eb' } } },
                yAxis: [
                    { type: 'value', name: '次數', min: 0, axisLabel: { fontSize: 10, color: '#9ca3af' }, splitLine: { lineStyle: { color: '#f3f4f6' } } },
                    { type: 'value', name: '比例', min: 0, max: 100, axisLabel: { formatter: '{value}%', fontSize: 10, color: '#9ca3af' }, splitLine: { show: false } }
                ],
                series: [
                    { name: '每日發生次數', type: 'bar', data: quantities, barMaxWidth: 24, itemStyle: { color: '#fca5a5', borderRadius: [4, 4, 0, 0] }, label: { show: true, position: 'top', fontSize: 9 } },
                    { name: '不良比例', type: 'line', yAxisIndex: 1, data: ratios, smooth: true, symbol: 'circle', symbolSize: 6, lineStyle: { color: '#dc2626', width: 2.5 }, itemStyle: { color: '#dc2626' }, label: { show: true, position: 'top', formatter: '{c}%', fontSize: 9 } }
                ]
            });
        });
    };
    const renderDafCharts = () => {
        Vue.nextTick(() => {
            const result = dafStatsDisplayResult.value;
            const reasonEl = document.getElementById('dafReasonChart');
            const trendEl = document.getElementById('dafTrendChart');
            if (reasonEl && result?.byType?.length) {
                if (!reasonChart || reasonChart.getDom() !== reasonEl) { reasonChart = disposeChart(reasonChart); reasonChart = echarts.init(reasonEl); }
                const rows = result.byType.slice(0, 10).reverse();
                reasonChart.setOption({
                    grid: { top: 12, right: 24, bottom: 24, left: 120 },
                    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, formatter: params => `${params[0].name}<br/><b>${params[0].value} 件</b>` },
                    xAxis: { type: 'value', minInterval: 1, axisLabel: { fontSize: 10, color: '#9ca3af' } },
                    yAxis: { type: 'category', data: rows.map(row => row.name), axisLabel: { fontSize: 10, color: '#6b7280' } },
                    series: [{ name: '不良數量', type: 'bar', data: rows.map(row => row.qty), barMaxWidth: 18, itemStyle: { color: '#dc2626', borderRadius: [0, 4, 4, 0] }, label: { show: true, position: 'right', fontSize: 10 } }]
                });
                if (reasonChart.off) reasonChart.off('click');
                if (reasonChart.on) reasonChart.on('click', params => { const name = params?.componentType === 'xAxis' ? params.value : params?.name; if (name) openDafDefectDetail(name); });
            } else reasonChart = disposeChart(reasonChart);
            if (trendEl && result?.daily?.length) {
                if (!trendChart || trendChart.getDom() !== trendEl) { trendChart = disposeChart(trendChart); trendChart = echarts.init(trendEl); }
                trendChart.setOption({ legend: { data: ['投入數', '良率'], top: 8, right: 10, textStyle: { fontSize: 11, color: '#6b7280' } }, grid: { top: 64, right: 58, bottom: 44, left: 48 }, tooltip: { trigger: 'axis', formatter: params => { let text = params[0]?.axisValue || ''; params.forEach(item => { text += `<br/>${item.marker}${item.seriesName}: <b>${item.seriesName === '良率' ? item.value + '%' : item.value.toLocaleString()}</b>`; }); return text; } }, xAxis: { type: 'category', data: result.daily.map(row => row.date.slice(5)), axisLabel: { fontSize: 10 } }, yAxis: [{ type: 'value', name: '投入', min: 0, axisLabel: { fontSize: 10, color: '#9ca3af' }, splitLine: { lineStyle: { color: '#f3f4f6' } } }, { type: 'value', name: '良率', min: 0, max: 100, axisLabel: { formatter: '{value}%', fontSize: 10 }, splitLine: { show: false } }], series: [{ name: '投入數', type: 'bar', data: result.daily.map(row => row.input), barMaxWidth: 24, itemStyle: { color: '#c4b5fd', borderRadius: [4, 4, 0, 0] } }, { name: '良率', type: 'line', yAxisIndex: 1, data: result.daily.map(row => Number(row.yieldRate)), smooth: true, symbol: 'circle', symbolSize: 6, lineStyle: { color: '#2563eb', width: 2.5 }, itemStyle: { color: '#2563eb' }, areaStyle: { color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: 'rgba(37,99,235,0.16)' }, { offset: 1, color: 'rgba(37,99,235,0)' }] } }, label: { show: true, position: 'top', formatter: '{c}%', fontSize: 9 } }] });
                if (trendChart.off) trendChart.off('click');
                if (trendChart.on) trendChart.on('click', params => { const day = result.daily?.[params?.dataIndex]; if (day) openDafTrendDetail(day); });
            } else trendChart = disposeChart(trendChart);
        });
    };
    dafModelMappings.value = readModelMappings();
    void ensureDafModelMappingsReady();
    learnModelMappings(dafBatches.value);
    watch(() => [dafStatsFilter.value.start, dafStatsFilter.value.end], () => {
        if (!applyingDafQuick && !applyingDafSharedStats) {
            dafStatsInteractionVersion += 1;
            dafQuickMode.value = null;
            dafQuickOffset.value = 0;
            activateDafCachedStats();
        }
        saveDafStatsState();
    });
    watch(() => [dafStatsFilter.value.model, dafStatsFilter.value.workOrder], () => {
        if (applyingDafSharedStats) return;
        dafStatsInteractionVersion += 1;
        activateDafCachedStats();
    });
    watch(() => dafStatsFilter.value.defectName, value => {
        dafDefectFilterByLine.value = { ...dafDefectFilterByLine.value, [currentDafLine()]: value || 'all' };
        saveDafStatsState();
        closeDafDefectDetail();
        closeDafModelStatsDetail();
        closeDafWorkOrderStatsDetail();
        closeDafOutputDetail();
    });
    watch(() => [dafQuickMode.value, dafQuickOffset.value], () => saveDafStatsState());
    watch(() => dafStatsDisplayResult.value, () => { if (currentTab.value === 'stats' && isDafLikeLine()) renderDafCharts(); });
    watch(dafDefectDetail, renderDafDefectTrendChart);
    watch(currentTab, tab => {
        if (!isDafLikeLine()) return;
        if (tab === 'stats') {
            renderDafCharts();
            void loadDafHistoricalDefectOptions();
            if (isUnifiedTestLine()) void loadSharedDafStatsState();
        }
        if (tab === 'report') renderDafCharts();
    });
    watch(currentLine, line => {
        if (line === 'TEST') {
            dafModelMappings.value = readModelMappings();
            restoreDafStatsState();
            dafUploadSummary.value = { files: 0, rows: 0, duplicates: 0, failed: [], failureDetails: [] };
            closeDafUploadErrorDetail();
            dafLastUpload.value = null;
            dafStatsResult.value = dafStatsResults.value[dafProcess.value] || null;
            if (currentTab.value === 'stats') {
                void loadDafHistoricalDefectOptions();
                void loadSharedDafStatsState();
            }
        }
    });
    watch(dafProcess, (line, previousLine) => {
        if (previousLine && TEST_PROCESS_IDS.includes(previousLine)) {
            dafDefectFilterByLine.value = { ...dafDefectFilterByLine.value, [previousLine]: dafStatsFilter.value.defectName || 'all' };
        }
        dafStatsFilter.value.defectName = dafDefectFilterByLine.value[line] || 'all';
        dafStatsInteractionVersion += 1;
        try { localStorage.setItem(TEST_PROCESS_STORAGE_KEY, dafProcess.value); } catch (e) {}
        dafDateIndexSource = null;
        dafDashboardCache.clear();
        if (currentTab.value === 'stats') void loadDafHistoricalDefectOptions(line);
        const activated = activateDafCachedStats();
        dafStatsResult.value = dafStatsResults.value[dafProcess.value] || dafStatsResult.value || null;
        if (!activated && currentTab.value === 'stats' && isUnifiedTestLine()) void loadSharedDafStatsState({ force: true, applyFilter: false });
        if (ctx.refreshDashboard && currentTab.value === 'dashboard') Promise.resolve(ctx.refreshDashboard()).then(() => ctx.initDashboardCharts?.());
    });
    subscribeDafRemoteChanges();
    // 不做固定時間輪詢；由使用者手動重新整理、上傳完成或執行統計時取得最新資料。
    window.addEventListener('resize', () => { if (reasonChart) reasonChart.resize(); if (trendChart) trendChart.resize(); if (defectTrendChart) defectTrendChart.resize(); });

    return {
        dafBatches, dafSummaryBatches, dafBatchesByDate, dafVisibleBatchCount, dafStatsFilter, dafStatsResult, dafStatsDisplayResult, dafHistoricalDefectOptions, dafHistoricalDefectOptionsLoading, dafHistoricalDefectOptionsReady, dafHistoricalDefectOptionsError, dafStatsLoading, dafStatsLoadingMessage, dafRemoteReady, dafRemoteChecking, dafRemoteError, dafLastUpload, dafUploadSummary, dafUploadProgress, dafUploadErrorDetail,
        dafModelOptions, dafWorkOrderOptions, dafUnknownModelModal, dafDefectDetail, dafQuickMode, dafQuickLabel, dafQuickRelative,
        dafProcess, dafProcessOptions: TEST_PROCESS_OPTIONS, dafProcessMeta, setDafProcess, loadDafHistoricalDefectOptions, dafDeletingFile, dafDeleteError,
        uploadDafFiles, loadDafData, calculateDafStats, ensureDafProcessDetails, deleteDafBatch, resolveDafUnknownModel, cancelDafUnknownModel, captureDafModelRuleText, openDafUploadErrorDetail, closeDafUploadErrorDetail,
        openDafDefectDetail, closeDafDefectDetail, dafModelDetail, openDafModelStatsDetail, closeDafModelStatsDetail, dafWorkOrderDetail, openDafWorkOrderStatsDetail, closeDafWorkOrderStatsDetail, dafOutputDetail, openDafOutputDetail, openDafTrendDetail, closeDafOutputDetail, setDafQuickMode, shiftDafQuick,
        getDafUploadedDates, getDafDashboardForDate, isDafDashboardDetailsLoaded, ensureDafDashboardDetails,
        renderDafCharts
    };
};
