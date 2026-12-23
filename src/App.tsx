import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";

import { MarkdownModal } from "@/components/MarkdownModal";
import { SourceDocumentViewerDrawer } from "@/components/SourceDocumentViewerDrawer";
import { SettingsModal, type SettingsTab } from "@/components/SettingsModal";
import { OnboardingWizard } from "@/components/OnboardingWizard";
import { DeepSeekBalanceChip } from "@/components/DeepSeekBalanceChip";
import { FeedbackButton } from "@/components/FeedbackButton";
import { ModuleTabs } from "@/components/ModuleTabs";
import { TodoBoard } from "@/components/TodoBoard";
import { MemoryView } from "@/components/memory/MemoryView";
// 私人专属功能接缝(双轨发布模型):开源仓返回 [] → 无「独立」顶层 tab。
import { getPrivateTopTabs } from "@/private";
import { HomeView, type HomeStatusWarning, type HomeViewMode } from "@/components/HomeView";
import { HomeDropZone } from "@/components/HomeDropZone";
import { isCriminalCase, splitCasesByDomain } from "@/lib/caseDomain";
import { getCaseDisplayName } from "@/lib/caseIdentity";
import { RunningTaskOverlay } from "@/components/RunningTaskOverlay";
import { RunningTaskProvider } from "@/contexts/RunningTaskContext";
import { UpdateAvailableDialog } from "@/components/UpdateAvailableDialog";
import { UpdateSuccessDialog } from "@/components/UpdateSuccessDialog";
import { consumeJustUpdated, type PendingUpdate } from "@/lib/updater";
import { VersionChip } from "@/components/VersionChip";
import { toast, dismissToast, ToastViewport } from "@/components/ui/toast";
import { TransactionModule } from "@/modules/transaction";
import { ToolsModule } from "@/modules/tools";
import type { InterestPrefill } from "@/modules/tools/calculators/InterestCalculator";
import type { SentencingPrefill } from "@/modules/tools/sentencing/prefill";
import { TeamModule } from "@/modules/team/TeamModule";
import { ExecutionModule } from "@/modules/execution";
import { IncomeModule } from "@/modules/income/IncomeModule";
import { CaseView } from "@/modules/litigation/components/CaseView";
import { ProgressBanner } from "@/modules/litigation/components/ProgressBanner";
import { confirmDialog } from "@/lib/dialog";
import {
  checkForUpdate,
  archiveCase,
  closeCase,
  deleteCase,
  getCaseArchivePreflight,
  closeAndArchiveCase,
  getCaseWithDocs,
  getSettings,
  globalExtractCase,
  commitMaterialPreflight,
  listCases,
  reopenCase,
  restoreCase,
  findFeishuCasePath,
  openInDefaultApp,
  previewMaterialImport,
  previewMaterialRefresh,
  revealInFinder,
  setDocumentDisplayName,
} from "@/lib/api";
import {
  type Case,
  type DocOcrStatusEvent,
  type Document,
  type MaterialDecisionInput,
  type MaterialPreflight,
  type ProgressEvent,
  type Settings,
  type UpdateInfo,
} from "@/lib/types";
import { MaterialPreflightDialog } from "@/components/MaterialPreflightDialog";

type ImportKeyIssue = { label: string; reason: "missing" | "unverified" };

function collectImportKeyIssues(s: Settings): ImportKeyIssue[] {
  const issues: ImportKeyIssue[] = [];
  const configured = (locator: string) =>
    s.credential_statuses?.find((status) => status.locator === locator)?.configured ?? false;

  {
    const filled = configured("provider/mineru/api-key");
    const verified = !!s.mineru_verified_at;
    if (!filled) {
      issues.push({ label: "MinerU API Token(云端 OCR)", reason: "missing" });
    } else if (!verified) {
      issues.push({ label: "MinerU API Token(云端 OCR)", reason: "unverified" });
    }
  }
  {
    const backend = s.cloud_llm_backend ?? "deepseek";
    const isMinimax = backend === "minimax";
    const isCompat = ["glm", "mimo", "custom"].includes(backend);
    const compatVerifiedAt =
      backend === "glm"
        ? s.glm_llm_verified_at || s.compat_llm_verified_at
        : backend === "mimo"
          ? s.mimo_llm_verified_at || s.compat_llm_verified_at
          : backend === "custom"
            ? s.custom_llm_verified_at || s.compat_llm_verified_at
            : s.compat_llm_verified_at;
      const filled = isMinimax
        ? configured("provider/minimax/api-key")
        : isCompat
          ? configured(`provider/${backend}/api-key`)
          : configured("provider/deepseek/api-key");
    const verified = isMinimax
      ? !!s.minimax_verified_at
      : isCompat
        ? !!compatVerifiedAt
        : !!s.deepseek_verified_at;
    const providerName = isMinimax
      ? "MiniMax"
      : isCompat
        ? { glm: "智谱 GLM", mimo: "小米 MiMo", custom: "自定义模型" }[backend] ??
          "云端模型"
        : "DeepSeek";
    const label = `${providerName} API Key(云端 LLM)`;
    if (!filled) {
      issues.push({ label, reason: "missing" });
    } else if (!verified) {
      issues.push({ label, reason: "unverified" });
    }
  }

  return issues;
}

function buildHomeStatusWarnings(s: Settings): HomeStatusWarning[] {
  return collectImportKeyIssues(s).map((issue) => ({
    kind: "blocking",
    text: `${issue.label}${issue.reason === "missing" ? "尚未填写" : "已填写但未通过验证"},导入前需要先完成配置。`,
    actionLabel: "去设置",
  }));
}

function App() {
  /** 全部已入库案件(按 updated_at 倒序) */
  const [cases, setCases] = useState<Case[]>([]);
  /** 当前选中案件 ID */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 当前选中案件的完整数据(case + docs),从 DB 读 */
  const [selectedCase, setSelectedCase] = useState<Case | null>(null);
  const [documents, setDocuments] = useState<Document[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [materialPreflight, setMaterialPreflight] = useState<MaterialPreflight | null>(
    null,
  );
  /** 当前打开的文档预览(点击 AI 产物或可读文档时弹) */
  const [previewDoc, setPreviewDoc] = useState<Document | null>(null);
  /** 源文件看板 Phase 1:当前在板内查看器抽屉打开的源文件(MD/原件双视图) */
  const [viewerDoc, setViewerDoc] = useState<Document | null>(null);
  const [viewerTargetPage, setViewerTargetPage] = useState<number | null>(null);
  /**
   * V0.3 D1+D2 · 写作模式:当前在 Milkdown 编辑器里打开的文书(null = 看板模式)。
   * 仅 chat_artifact 文书(is_ai_artifact + category∈文书类型)可进编辑器。切案件重置。
   */
  const [editingDoc, setEditingDoc] = useState<Document | null>(null);
  /** 案件分析报告弹窗(点详情页 📖 按钮触发,渲染 case_report_path 的 MD) */
  const [reportModalCase, setReportModalCase] = useState<Case | null>(null);
  /** 报告抽取中(没现成报告时点按钮,触发 globalExtractCase) */
  const [reportLoading, setReportLoading] = useState(false);
  /** 2026-05-25 · 工具模块预填(从执行案件「算执行款」跳过来时带数据:本金/起算日/还款记录)*/
  const [toolsRoute, setToolsRoute] = useState<{
    tool: "interest" | "courtfiling" | "sentencing" | null;
    interestPrefill: InterestPrefill | null;
    sentencingPrefill: SentencingPrefill | null;
    /** 自增 nonce:即使 tool 不变也强制 ToolsModule 重新打开(用于「重复跳转」) */
    nonce: number;
  }>({ tool: null, interestPrefill: null, sentencingPrefill: null, nonce: 0 });
  /**
   * 2026-05-25 V0.1.8 · 设置 page 是否有未保存改动(从 SettingsModal page 模式上报)。
   * 切别的 tab 时会先 confirm,避免静默丢修改。
   */
  const [settingsDirty, setSettingsDirty] = useState(false);
  /** 2026-05-25 V0.1.8 · 当前 App 版本(从 Tauri API 拿,等同 Cargo.toml CARGO_PKG_VERSION) */
  const [appVer, setAppVer] = useState<string>("");
  /** 2026-05-25 V0.1.8 · 远程版本检测结果(启动时静默 fetch + 用户手动检查会更新) */
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  /** 2026-05-25 V0.1.8 · 是否弹「发现新版本」对话框 */
  const [showUpdateDialog, setShowUpdateDialog] = useState(false);
  // 应用内更新重启后弹一次「升级成功」
  const [justUpdated, setJustUpdated] = useState<PendingUpdate | null>(null);
  /** 后台抽取进度(每个 case_id 对应一份独立进度) */
  const [progress, setProgress] = useState<ProgressEvent | null>(null);
  // 单文档云端 OCR 轮询子状态(独立 state,不混进 progress 以免每拍重算把进度条闪回 0%)
  const [ocrSub, setOcrSub] = useState<DocOcrStatusEvent | null>(null);
  /** 视图模式:home = 案件看板首页, detail = 单案件详情。默认 home。(仅诉讼模块用) */
  const [view, setView] = useState<"home" | "detail">("home");
  /** 是否正在跑 reaggregate_all_cases(详情页"重新计算画像"按钮触发) */
  /**
   * 2026-05-24 b:顶部三模块 tab(诉讼 / 非诉 / 工具)。默认诉讼。
   * 各模块完全独立 — 切到非诉/工具不影响诉讼的 cases/selectedId 等 state。
   */
  // string 而非 ModuleId:私人专属顶层 tab(「独立」)的 id 由接缝动态提供,开源仓为空。
  const [activeModule, setActiveModule] = useState<string>("workspace");
  const [previousHomeMode, setPreviousHomeMode] = useState<HomeViewMode>("workspace");
  /**
   * F2(2026-06-18):刚导入案件的 id —— 用来「识别为刑事案件后自动切到刑事 tab」。
   * 刑事案件被 civilCases 过滤掉,导入后若不切 tab 会在诉讼 tab「看不见」;但导入瞬间
   * 罪名等 agg 字段尚未抽出,故记下 id,等抽取完成回调里再判一次刑事并切换(一次性)。
   * 限定只对「刚导入的这一个」生效,避免用户手动切回诉讼时被弹回刑事 tab。
   */
  const justImportedCaseRef = useRef<string | null>(null);
  /** 进度条最小化状态(作者 2026-05-23 晚十:文件多时不挡其他东西) */
  const [progressMinimized, setProgressMinimized] = useState(false);
  /**
   * Onboarding 向导是否打开。
   * 首次启动检测 settings.json 里 cloud_enabled 是否决定过(用是否有 token / endpoint 之类的字段判定),
   * 没决定就强制弹,选完才能用 App。
   * 2026-05-23 作者隐私分流决策 — 见 docs/产品决策与理念.md 第 2 节。
   */
  const [showOnboarding, setShowOnboarding] = useState(false);
  /** 用户显示称呼(用于首页问候) */
  const [userDisplayName, setUserDisplayName] = useState<string | null>(null);
  /**
   * 案件详情页 — 编辑模式开关。
   *
   * P1 (V0.1.13) 起,案件详情页右上角"齿轮"已改成"铅笔":点了进入编辑模式,
   * 字段可改 / 卡片可拖 / 表格行可删(P3 接 UI)。每次切案件自动重置回 false。
   */
  const [isEditMode, setIsEditMode] = useState(false);
  /**
   * 2026-05-24 e:LLM provider 是否走云端 + DeepSeek key 是否就绪。
   * 用来决定 ModuleTabs 右侧是否显示 DeepSeekBalanceChip。
   */
  const [showDeepSeekChip, setShowDeepSeekChip] = useState(false);
  const [networkStatus, setNetworkStatus] = useState<
    "unknown" | "online" | "offline"
  >("unknown");
  const [homeStatusWarnings, setHomeStatusWarnings] = useState<
    HomeStatusWarning[]
  >([]);

  // 首次启动检测是否需要 onboarding + 判断是否显示 DeepSeek chip / 首页配置提示
  useEffect(() => {
    getSettings()
      .then((s) => {
        setUserDisplayName(s.user_display_name);
        // setup_completed 标志位是 onboarding 唯一可信凭证 —— 完成 wizard 时显式置 true。
        if (!s.setup_completed) {
          setShowOnboarding(true);
        }
        // 2026-05-27 简化:**只要填了 DeepSeek API key 就显示余额 chip**。
        //
        // 之前还要 llm_provider==='cloud' 才显示,但这导致两种 false-negative:
        //   1. 用户选 LLM=local 但仍填了 cloud key 备用 — 看不到余额变化
        //   2. 用户 OCR cloud + LLM local — 实际不调 DeepSeek,但用户可能想看余额
        //   3. chat 功能跑起来后,即便 effective provider 是 local,
        //      用户也可能临时切回 cloud 跑生成任务
        // 老板 2026-05-27 反馈:同事配了 key 但 chip 不显示,核心问题是判定太严格。
        const hasDeepSeekKey =
          s.credential_statuses?.some(
            (status) =>
              status.locator === "provider/deepseek/api-key" && status.configured,
          ) ?? false;
        setShowDeepSeekChip(hasDeepSeekKey);
        setHomeStatusWarnings(buildHomeStatusWarnings(s));
      })
      .catch((err) => console.error("加载 settings 失败:", err));
  }, []);

  useEffect(() => {
    const updateNetworkStatus = () => {
      setNetworkStatus(navigator.onLine ? "online" : "offline");
    };
    updateNetworkStatus();
    window.addEventListener("online", updateNetworkStatus);
    window.addEventListener("offline", updateNetworkStatus);
    return () => {
      window.removeEventListener("online", updateNetworkStatus);
      window.removeEventListener("offline", updateNetworkStatus);
    };
  }, []);

  // 2026-05-25 V0.1.8 · 启动:拿当前版本 + 静默检测远程版本(失败不报错)
  useEffect(() => {
    getVersion()
      .then(setAppVer)
      .catch(() => {});
    // 应用内更新重启后:命中则弹「升级成功 + 更新内容」(只弹一次)
    consumeJustUpdated()
      .then((p) => {
        if (p) setJustUpdated(p);
      })
      .catch(() => {});
    // 方律个人版默认由后端关闭远程更新检查;这里保留编译期开关作为二次保险。
    // 后续如要启用 GitHub 私有发布通道,先恢复后端检查,再放开这里的自动提示。
    if (import.meta.env.VITE_NO_UPDATE_CHECK !== "1") {
      checkForUpdate()
        .then((info) => {
          setUpdateInfo(info);
          // 2026-06-11 反馈:每个新版本只自动弹一次,不要每次启动都弹
          // (开源用户基于旧版二改的,疯狂弹窗会严重打扰)。弹过的版本号记
          // localStorage;下次远程版本没变就不再弹;发了更新的版本再弹一次。
          // 用户仍可随时点右下角版本 chip 主动查看更新。
          const PROMPTED_KEY = "fanglv-caseboard.update_prompted_version";
          if (info.has_update && info.latest) {
            let prompted: string | null = null;
            try {
              prompted = localStorage.getItem(PROMPTED_KEY);
            } catch {
              /* localStorage 不可用就退回每次弹 */
            }
            if (prompted !== info.latest) {
              setShowUpdateDialog(true);
              try {
                localStorage.setItem(PROMPTED_KEY, info.latest);
              } catch {
                /* 存不进就下次再弹,无伤 */
              }
            }
          }
        })
        .catch(() => {
          // 静默失败:断网 / CDN 抽风都不打扰
        });
    }
  }, []);

  // 切 tab 包装:从设置 tab 切走时,如果有未保存改动,先 confirm。
  // 返回 boolean 让「工作台」全局 reset 只在确认离开设置后继续执行。
  const setActiveModuleSafe = useCallback(
    async (target: string) => {
      if (activeModule === "settings" && target !== "settings" && settingsDirty) {
        const ok = await confirmDialog(
          "设置里有未保存的改动,切走会丢失这些改动 — 确定继续吗?",
          { danger: true, okLabel: "继续切换" },
        );
        if (!ok) return false;
        setSettingsDirty(false); // 用户确认了,清掉脏标记
      }
      setActiveModule(target);
      return true;
    },
    [activeModule, settingsDirty],
  );

  // 2026-06-16 · 进入设置时初始落在哪个 tab(默认通用;导入缺 LLM key 深链到大脑)
  const [settingsInitialTab, setSettingsInitialTab] = useState<
    SettingsTab | undefined
  >(undefined);

  // 语义化别名 — 所有"打开设置"的入口走这条(过去是 setShowSettings(true) 弹 modal)
  // 普通打开 → 落默认 tab(通用)
  const openSettings = useCallback(() => {
    setSettingsInitialTab(undefined);
    setActiveModuleSafe("settings");
  }, [setActiveModuleSafe]);
  // 深链到指定 tab(导入缺 key → 大脑)
  const openSettingsTab = useCallback(
    (tab: SettingsTab) => {
      setSettingsInitialTab(tab);
      setActiveModuleSafe("settings");
    },
    [setActiveModuleSafe],
  );

  // 案件详情页「开始立案」检测到环境没装好时,会派发此事件 → 跳到法律工具的
  // 「辅助在线立案」标签页(那里能一键装环境)。用全局事件避免深层 prop 钻透。
  useEffect(() => {
    const handler = () => {
      setToolsRoute((r) => ({ tool: "courtfiling", interestPrefill: null, sentencingPrefill: null, nonce: r.nonce + 1 }));
      void setActiveModuleSafe("tools");
    };
    window.addEventListener("caseboard:open-filing-env", handler);
    return () => window.removeEventListener("caseboard:open-filing-env", handler);
  }, [setActiveModuleSafe]);

  // onboarding / settings 修改完后,刷新 userDisplayName + DeepSeek chip 判断。
  // 2026-05-27 跟启动逻辑对齐:只要填了 key 就显示 chip(详见上面 useEffect 注释)。
  // 之前这里还在用 isCloud 严格判断,导致同事 onboarding 选 local + 设置里补填 cloud key
  // 后,关掉设置面板触发本回调,chip 就被错误隐藏。
  const refreshUserDisplayName = useCallback(() => {
    getSettings()
      .then((s) => {
        setUserDisplayName(s.user_display_name);
        const hasDeepSeekKey =
          s.credential_statuses?.some(
            (status) =>
              status.locator === "provider/deepseek/api-key" && status.configured,
          ) ?? false;
        setShowDeepSeekChip(hasDeepSeekKey);
        setHomeStatusWarnings(buildHomeStatusWarnings(s));
      })
      .catch(console.error);
  }, []);

  // 订阅后台抽取进度事件
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    listen<ProgressEvent>("extraction_progress", (event) => {
      // OCR 轮询子状态:单独存,不替换 progress(否则主进度条 percent 每拍重算闪回 0%)
      if (event.payload.stage === "doc_ocr_status") {
        setOcrSub(event.payload);
        return;
      }
      setProgress(event.payload);
      // 任何主进度事件到来都清掉上一份 OCR 子状态(那份只在某文档轮询期间有意义)
      setOcrSub(null);
      // 处理完成后:刷新当前案件(case 表的 agg_* + documents 列表)+ 5 秒后清进度条
      if (event.payload.stage === "completed") {
        // ⭐ 2026-05-23 晚十 修 bug:之前只刷 documents 没刷 case,导致 selectedCase.agg_computed_at 一直空,详情页"正在抽取"占位不消失
        if (selectedId && event.payload.case_id === selectedId) {
          getCaseWithDocs(selectedId)
            .then((r) => {
              setSelectedCase(r.case);
              setDocuments(r.documents);
              // F2:刚导入的案件,抽取完成后罪名等字段就位 → 若识别为刑事且还没切过,平滑切到刑事 tab
              //(一次性:无论是否刑事都清掉标记,避免后续重抽再触发 / 把用户困在刑事 tab)。
              if (justImportedCaseRef.current === r.case.id) {
                justImportedCaseRef.current = null;
                if (isCriminalCase(r.case)) {
                  void setActiveModuleSafe("criminal");
                }
              }
            })
            .catch(() => {});
        }
        // 同时刷案件列表(首页卡片要更新)
        listCases().then(setCases).catch(() => {});
        window.setTimeout(() => setProgress(null), 5000);
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((e) => console.warn("listen extraction_progress failed", e));
    return () => {
      if (unlisten) unlisten();
    };
    // selectedId 变了也要重新订阅
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // 老版本升级 / 新装用户:后端启动时自动创建了本地知识库 → 弹一次提示,
  // 让用户知道「越用越省钱」(法规/案例自动入库 + 本地命中)已开启。
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    listen<string>("local-kb-auto-created", () => {
      toast("已为你创建本地知识库,以后查到的法规 / 案例会自动入库,越用越省钱", "success");
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((e) => console.warn("listen local-kb-auto-created failed", e));
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // 启动时从 DB 拉取已有案件(不自动跳转到任何案件,默认停在首页)
  useEffect(() => {
    let cancelled = false;
    listCases()
      .then((all) => {
        if (cancelled) return;
        setCases(all);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 选中案件变化时拉详情 + 重置编辑模式(切案件别带状态过来)
  useEffect(() => {
    setIsEditMode(false);
    // V0.3 D1+D2 · 切案件重置写作模式,否则 A 案的编辑器带进 B 案
    setEditingDoc(null);
    if (!selectedId) {
      setSelectedCase(null);
      setDocuments([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    getCaseWithDocs(selectedId)
      .then((r) => {
        if (cancelled) return;
        setSelectedCase(r.case);
        setDocuments(r.documents);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // 预检只读文件元数据；用户确认后才建案、同步文档和创建识别队列。
  const importSingle = useCallback(async (path: string) => {
    setLoading(true);
    setError(null);
    try {
      setMaterialPreflight(
        await previewMaterialImport(
          path,
          activeModule === "criminal" ? "criminal" : "civil",
        ),
      );
    } catch (e) {
      setError(String(e));
      toast(`材料预检失败：${e}`, "error", 7000);
    } finally {
      setLoading(false);
    }
  }, [activeModule]);

  // 所有拖拽/选择目录入口统一先进入材料预检，避免旧入口绕过三态确认。
  const doImport = useCallback(
    async (path: string) => {
      setError(null);
      await importSingle(path);
    },
    [importSingle],
  );

  // 点「导入案件」按钮:校验 key → 弹系统选目录器 → 导入。
  const handleImport = useCallback(async () => {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "选择案件文件夹",
    });
    if (typeof selected !== "string") return;
    await doImport(selected);
  }, [doImport]);

  // 点飞书日历事件后导入对应文件夹:先按事件标题反查飞书案件池里的本地路径,
  // 反查不到再弹文件夹选择器。(整合外部贡献 PR #9,gcheng-001)
  const handleCalendarImport = useCallback(
    async (eventTitle: string) => {
      try {
        const localPath = await findFeishuCasePath(eventTitle);
        if (localPath) {
          await doImport(localPath);
          return;
        }
      } catch (e) {
        console.warn("findFeishuCasePath failed:", e);
      }
      const selected = await open({
        directory: true,
        multiple: false,
        title: `选择「${eventTitle}」的案件文件夹`,
      });
      if (typeof selected === "string") {
        await doImport(selected);
      }
    },
    [doImport],
  );

  // 首页拖拽文件夹进来:校验 key → 直接导入拖入的路径(走和按钮同一条管线)。
  const handleDropImport = useCallback(
    async (path: string) => {
      await doImport(path);
    },
    [doImport],
  );

  /**
   * 文档点击行为:文本类弹 markdown 预览,非文本类用系统默认应用打开。
   * 错误时不在主页面打断,console.warn 即可(下次可以加 toast)。
   */
  const handleOpenDoc = useCallback((doc: Document, targetPage?: number | null) => {
    // 源文件看板 Phase 1(2026-06-19):真实导入的源文件(非 AI 产物)→ 板内查看器抽屉
    // (「处理后 MD / 原件」双 tab,板内看 PDF/图片、MD 失真时切原件核对)。
    // AI 产物 / 报告 / chat 文书仍走 MarkdownModal —— 它们 MD-native,「原件」tab 无意义。
    if (!doc.is_ai_artifact) {
      setViewerTargetPage(targetPage ?? null);
      setViewerDoc(doc);
      return;
    }
    // 2026-05-31 · 抽取成功的文件(PDF/扫描件/docx 等)点击优先看「处理后的文本(MD)」
    // —— 这正是 AI 实际读到的内容,也方便核对抽取质量;原件仍可用行尾「在 Finder 打开」。
    // 见下方 MarkdownModal 的 previewExtractedPath 逻辑。
    const hasExtracted =
      doc.extraction_status === "done" && !!doc.extracted_text_path;
    // App 内预览能力覆盖的文件类型:
    //   .md/.markdown/.txt   → react-markdown
    //   .html/.htm           → iframe sandbox
    //   .docx/.doc/.rtf/.odt → macOS textutil 抽纯文本
    // 其他(.pdf/.png/...)原本走系统默认应用;现在抽取成功的也能 App 内看处理后文本。
    const isPreviewable = /\.(md|markdown|html?|txt|docx?|rtf|odt)$/i.test(
      doc.filename,
    );
    if (hasExtracted || isPreviewable) {
      setPreviewDoc(doc);
      return;
    }
    openInDefaultApp(doc.source_path).catch((e) => {
      console.warn("open_in_default_app failed", e);
      setError(String(e));
    });
  }, []);

  const handleRevealDoc = useCallback((doc: Document) => {
    revealInFinder(doc.source_path).catch((e) => {
      console.warn("reveal_in_finder failed", e);
      setError(String(e));
    });
  }, []);

  const handleRevealCase = useCallback(() => {
    if (!selectedCase) return;
    revealInFinder(selectedCase.source_folder).catch((e) => {
      console.warn("reveal case folder failed", e);
      setError(String(e));
    });
  }, [selectedCase]);

  /**
   * 删除当前案件。需要先弹原生 confirm 确认。
   * 删除后切到列表第一个案件,如果列表空了回到 EmptyState。
   */
  const handleDeleteCase = useCallback(async () => {
    if (!selectedCase) return;
    const confirmed = await confirmDialog(
      `确定要从看板删除「${getCaseDisplayName(selectedCase)}」吗?\n\n` +
        `只删 CaseBoard 数据库里的记录,你的原始文件夹「${selectedCase.source_folder}」不会动,以后还可以重新导入。`,
      { danger: true, okLabel: "删除案件" },
    );
    if (!confirmed) return;

    try {
      await deleteCase(selectedCase.id);
      const all = await listCases();
      setCases(all);
      setSelectedId(all.length > 0 ? all[0].id : null);
      toast("已从看板删除(原始文件夹未动)", "success");
    } catch (e) {
      setError(String(e));
    }
  }, [selectedCase]);

  /**
   * 首页右键卡片「删除」:按 id 删任意案件(不依赖当前选中)。同样先弹原生 confirm。
   * 删的若正是当前选中案件,则把选中重置到列表第一个(或清空)。
   */
  const handleDeleteCaseById = useCallback(
    async (id: string) => {
      const target = cases.find((c) => c.id === id);
      if (!target) return;
      const confirmed = await confirmDialog(
        `确定要从看板删除「${getCaseDisplayName(target)}」吗?\n\n` +
          `只删 CaseBoard 数据库里的记录,你的原始文件夹「${target.source_folder}」不会动,以后还可以重新导入。`,
        { danger: true, okLabel: "删除案件" },
      );
      if (!confirmed) return;
      try {
        await deleteCase(id);
        const all = await listCases();
        setCases(all);
        setSelectedId((prev) =>
          prev === id ? (all.length > 0 ? all[0].id : null) : prev,
        );
        toast("已从看板删除(原始文件夹未动)", "success");
      } catch (e) {
        setError(String(e));
        toast(`删除失败:${e}`, "error", 6000);
      }
    },
    [cases],
  );

  const applyCaseLifecycle = useCallback(
    async (caseId: string, action: "close_archive" | "close" | "reopen" | "archive" | "restore") => {
      const target = cases.find((caseData) => caseData.id === caseId);
      if (!target) return;
      const labels = {
        close: "标记办结",
        close_archive: "办结并归档",
        reopen: "恢复在办",
        archive: "归档案件",
        restore: "从归档恢复",
      } as const;
      if (action === "archive" || action === "close_archive") {
        const preflight = await getCaseArchivePreflight(caseId).catch(() => null);
        if (!preflight) { toast("无法核对未办待办，已停止归档","error"); return; }
        const todoWarning = preflight.open_todo_count > 0
          ? `\n\n本案还有 ${preflight.open_todo_count} 项未完成待办。继续归档后，这些待办仍会保留，但不再进入默认在办提醒。`
          : "";
        const ok = await confirmDialog(
          `确认${labels[action]}「${getCaseDisplayName(target)}」？归档不会删除材料、收费、待办、进展、联系人、飞书绑定或本地文件夹。${todoWarning}`,
          { okLabel: labels[action] },
        );
        if (!ok) return;
      } else {
        const ok = await confirmDialog(`确认${labels[action]}「${getCaseDisplayName(target)}」？`, {
          okLabel: labels[action],
        });
        if (!ok) return;
      }
      const now = new Date();
      const localDay = [now.getFullYear(),String(now.getMonth()+1).padStart(2,"0"),String(now.getDate()).padStart(2,"0")].join("-");
      const occurredOn = window.prompt(`${labels[action]}日期（YYYY-MM-DD）`, localDay);
      if (occurredOn === null) return;
      const note = window.prompt(`${labels[action]}备注（可留空）`, "");
      if (note === null) return;
      try {
        const input = { case_id: caseId, occurred_on: occurredOn, note };
        const updated = action === "close_archive" ? await closeAndArchiveCase(input) : action === "close"
          ? await closeCase(input)
          : action === "reopen"
            ? await reopenCase(input)
            : action === "archive"
              ? await archiveCase(input)
              : await restoreCase(input);
        setCases((current) => current.map((caseData) => caseData.id === caseId ? updated : caseData));
        if (selectedCase?.id === caseId) setSelectedCase(updated);
        toast(`${labels[action]}成功`, "success");
      } catch (e) {
        toast(`${labels[action]}失败：${String(e)}`, "error");
      }
    },
    [cases, selectedCase],
  );

  /**
   * 首页「多选」批量删除:一次确认 → 逐个删 → 刷新一次。只删库记录,不动原始文件夹。
   */
  const handleDeleteCases = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      const names = ids
        .map((id) => {
          const caseData = cases.find((c) => c.id === id);
          return caseData ? getCaseDisplayName(caseData) : null;
        })
        .filter((n): n is string => !!n);
      const preview =
        names.slice(0, 5).join("、") +
        (names.length > 5 ? ` 等 ${names.length} 个` : "");
      const confirmed = await confirmDialog(
        `确定要从看板删除选中的 ${ids.length} 个案件吗?\n\n${preview}\n\n` +
          `只删 CaseBoard 数据库里的记录,你的原始文件夹不会动,以后还可以重新导入。`,
        { danger: true, okLabel: `删除 ${ids.length} 个案件` },
      );
      if (!confirmed) return;
      let deleted = 0;
      try {
        for (const id of ids) {
          await deleteCase(id);
          deleted += 1;
        }
        toast(`已删除 ${ids.length} 个案件(原始文件夹未动)`, "success");
      } catch (e) {
        setError(String(e));
        toast(
          `批量删除中断:成功 ${deleted}/${ids.length} 个,错误:${e}`,
          "error",
          7000,
        );
      } finally {
        // 无论成功/中断都刷新一次,反映已删的部分
        const all = await listCases();
        setCases(all);
        setSelectedId((prev) =>
          prev && ids.includes(prev) ? (all.length > 0 ? all[0].id : null) : prev,
        );
      }
    },
    [cases],
  );

  /**
   * 2026-05-24 i:打开案件分析报告。
   * - 如果当前案件已经有 case_report_path,直接弹 MarkdownModal
   * - 如果没有(还没跑过全局抽),先调 globalExtractCase → 等完成 → 刷新 case → 弹 Modal
   */
  const handleOpenReport = useCallback(async () => {
    if (!selectedCase) return;
    // 已有报告:直接弹
    if (selectedCase.case_report_path) {
      setReportModalCase(selectedCase);
      return;
    }
    // 没有报告 → 触发抽取
    setReportLoading(true);
    // 长任务态:duration=0 不自动消失,finally 里 dismiss
    const reportToastId = toast("正在生成案件报告(~ 10-30 秒)…", "info", 0);
    try {
      const r = await globalExtractCase(selectedCase.id);
      if (!r.table_ok) {
        toast(r.error || "本次未更新案件资料", "info");
        return;
      }
      // 刷新案件拿新 case_report_path
      const fresh = await getCaseWithDocs(selectedCase.id);
      setSelectedCase(fresh.case);
      setDocuments(fresh.documents);
      // 顺便更新 cases 列表里的对应项
      setCases((prev) => prev.map((c) => (c.id === fresh.case.id ? fresh.case : c)));
      if (!r.report_ok || r.error) {
        toast(r.error || "画像已更新，但报告未生成", "info");
        if (!r.report_ok) return;
      }
      if (fresh.case.case_report_path) {
        setReportModalCase(fresh.case);
        if (!r.error) toast(`报告生成完成 · ${(r.elapsed_ms / 1000).toFixed(1)} 秒`, "success");
      } else {
        setError("报告生成完成,但未找到报告文件");
      }
    } catch (e) {
      setError(`报告生成失败:${e}`);
    } finally {
      setReportLoading(false);
      dismissToast(reportToastId);
    }
  }, [selectedCase]);

  /** 是否正在跑刷新源文件(disable 按钮防重复点) */
  const [refreshingFiles, setRefreshingFiles] = useState(false);

  /** 刷新也先做只读预检；新增文件保持待确认，不能隐式进入 OCR/LLM。 */
  const handleRefreshFiles = useCallback(async () => {
    if (!selectedCase || refreshingFiles) return;
    setRefreshingFiles(true);
    try {
      setMaterialPreflight(await previewMaterialRefresh(selectedCase.id));
    } catch (e) {
      setError(`刷新源文件失败: ${e}`);
    } finally {
      setRefreshingFiles(false);
    }
  }, [selectedCase, refreshingFiles]);

  const confirmMaterialPreflight = useCallback(
    async (decisions: MaterialDecisionInput[], startProcessing: boolean) => {
      if (!materialPreflight || loading) return;
      setLoading(true);
      try {
        const result = await commitMaterialPreflight({
          mode: materialPreflight.mode,
          caseId: materialPreflight.caseId,
          rootPath: materialPreflight.rootPath,
          legalDomain: materialPreflight.legalDomain,
          decisions,
          startProcessing,
        });
        setMaterialPreflight(null);
        const all = await listCases();
        setCases(all);
        setSelectedId(result.case.id);
        setSelectedCase(result.case);
        setDocuments(result.documents);
        setView("detail");
        justImportedCaseRef.current = result.case.id;
        if (isCriminalCase(result.case)) {
          justImportedCaseRef.current = null;
          void setActiveModuleSafe("criminal");
        }
        const recognized = decisions.filter(
          (decision) => decision.disposition === "recognize",
        ).length;
        toast(
          startProcessing && recognized
            ? `材料决策已保存，${recognized} 份已进入识别队列`
            : "材料决策已保存",
          "success",
        );
      } catch (e) {
        toast(`提交材料预检失败：${e}`, "error", 7000);
      } finally {
        setLoading(false);
      }
    },
    [loading, materialPreflight],
  );

  /**
   * 2026-05-27 V0.1.13+ chat artifact 完成后的轻量 reload。
   *
   * 跟 `handleRefreshFiles` 的区别:**不**走 sync_documents_for_case,只重读 DB。
   * 原因:chat artifact 写到 app data(`extracts/<case_id>/chat_artifacts/`),
   * 不在源文件夹里;走 sync 会触发不必要的源文件夹 diff,且 UI 会显示"新增 1"
   * 让人困惑。这里只刷 React 状态,让新 artifact 出现在文档列表。
   */
  const handleReloadCase = useCallback(async () => {
    if (!selectedId) return;
    try {
      const r = await getCaseWithDocs(selectedId);
      setSelectedCase(r.case);
      setDocuments(r.documents);
      setCases((current) =>
        current.map((caseData) => (caseData.id === r.case.id ? r.case : caseData)),
      );
    } catch {
      /* 不阻塞 */
    }
  }, [selectedId]);

  /**
   * V0.3 D2 · chat 落了 save_artifact 文书后:reload 案件 + **自动进编辑器打开该文书**。
   * docId 空字符串 = 只 reload(后端没回传 id 的兜底,例如老路径)。
   * 用 reload 拿到的 fresh documents 找目标(不能读 setDocuments 后的 state,异步)。
   */
  const handleArtifactCreated = useCallback(
    async (docId: string) => {
      if (!selectedId) return;
      try {
        const r = await getCaseWithDocs(selectedId);
        setSelectedCase(r.case);
        setDocuments(r.documents);
        if (docId) {
          const target = r.documents.find((d) => d.id === docId);
          if (target) setEditingDoc(target);
        }
      } catch {
        /* 不阻塞 */
      }
    },
    [selectedId],
  );

  /** V0.3 D1+D2 · 在编辑器里打开一份文书(从 MarkdownModal「✏️ 进行编辑」入口) */
  const handleOpenEditor = useCallback((doc: Document) => {
    setPreviewDoc(null);
    setEditingDoc(doc);
  }, []);

  /** V0.3 D1+D2 · 关闭编辑器,回看板模式 */
  const handleCloseEditor = useCallback(() => {
    setEditingDoc(null);
  }, []);

  // macOS 键盘快捷键
  //   Cmd+O 导入 / Cmd+, 设置 / Cmd+R 重扫
  // 必须在所有 early return 之前(React Hooks 规则:每次 render 调用相同顺序的 hooks)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!e.metaKey) return;
      switch (e.key) {
        case "o":
        case "O":
          e.preventDefault();
          handleImport();
          break;
        case ",":
          e.preventDefault();
          openSettings();
          break;
        case "r":
        case "R":
          if (selectedCase) {
            e.preventDefault();
            handleImport();
          }
          break;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleImport, selectedCase, openSettings]);

  // ========================================================================
  // 所有 hooks 声明完毕,以下可以做条件渲染 / 路由
  // ========================================================================

  // 诉讼/刑事模块内部子路由:首页 (HomeView) ↔ 案件详情 (CaseView)
  const { civil: civilCases, criminal: criminalCases } = useMemo(
    () => splitCasesByDomain(cases),
    [cases],
  );

  const openCaseFromHome = async (caseId: string, from: HomeViewMode) => {
    const targetCase = cases.find((c) => c.id === caseId);
    const targetModule =
      targetCase && isCriminalCase(targetCase) ? "criminal" : "litigation";
    const switched = await setActiveModuleSafe(targetModule);
    if (!switched) return;
    setPreviousHomeMode(from);
    setSelectedId(caseId);
    setView("detail");
  };
  const goModuleHome = async () => {
    const targetModule =
      previousHomeMode === "workspace"
        ? "workspace"
        : previousHomeMode === "criminal"
          ? "criminal"
          : "litigation";
    const switched = await setActiveModuleSafe(targetModule);
    if (!switched) return;
    setView("home");
    setSelectedId(null);
  };
  const goWorkspaceHome = async () => {
    const switched = await setActiveModuleSafe("workspace");
    if (!switched) return;
    setPreviousHomeMode("workspace");
    setView("home");
    setSelectedId(null);
  };

  // 诉讼 / 刑事 共享导入·PDF分类·OCR·全局抽取·case+document 数据层,只按「领域」过滤显示
  //(归类启发式见 src/lib/caseDomain.ts:刑事案件进刑事 tab,其余进诉讼 tab)。
  // selectedId/view 也共享,故详情分支额外校验 selectedId 属于本领域,避免切 tab 串案件。
  // 一个案件详情视图的公共 props(诉讼/刑事复用,只换 cases 子集与 domain)。
  const caseViewCommonProps = {
    selectedCase,
    documents,
    loading,
    error,
    onSwitchCase: setSelectedId,
    onGoHome: goModuleHome,
    onOpenDoc: handleOpenDoc,
    onRevealDoc: handleRevealDoc,
    onRevealCase: handleRevealCase,
    isEditMode,
    onToggleEditMode: () => setIsEditMode((v) => !v),
    onDeleteCase: handleDeleteCase,
    onCaseLifecycle: (action: "close" | "reopen" | "archive" | "restore") => {
      if (selectedCase) void applyCaseLifecycle(selectedCase.id, action);
    },
    onRefreshFiles: handleRefreshFiles,
    refreshingFiles,
    onOpenReport: handleOpenReport,
    reportLoading,
    onReloadCase: handleReloadCase,
    editingDoc,
    onCloseEditor: handleCloseEditor,
    onArtifactCreated: handleArtifactCreated,
    onOpenSentencing: (prefill: SentencingPrefill) => {
      setToolsRoute((route) => ({
        tool: "sentencing",
        interestPrefill: null,
        sentencingPrefill: prefill,
        nonce: route.nonce + 1,
      }));
      void setActiveModuleSafe("tools");
    },
  };

  const workspaceBody = (
    <HomeDropZone onImportPath={handleDropImport}>
      <HomeView
        mode="workspace"
        cases={cases}
        userDisplayName={userDisplayName}
        onPickCase={(caseId) => {
          void openCaseFromHome(caseId, "workspace");
        }}
        onImport={handleImport}
        onDeleteCase={handleDeleteCaseById}
        onDeleteCases={handleDeleteCases}
        onCloseArchive={(caseId) => void applyCaseLifecycle(caseId, "close_archive")}
        onRestoreCase={(caseId) => void applyCaseLifecycle(caseId, "restore")}
        onImportFolder={handleCalendarImport}
        networkStatus={networkStatus}
        configWarnings={homeStatusWarnings}
        onOpenSettings={() => openSettingsTab("brain")}
        onOpenCriminalModule={() => {
          void setActiveModuleSafe("criminal");
        }}
        onOpenCivilModule={() => {
          void setActiveModuleSafe("litigation");
        }}
        onOpenExecutionModule={() => {
          void setActiveModuleSafe("execution");
        }}
      />
    </HomeDropZone>
  );

  // 诉讼模块整体渲染:选中民事案件→CaseView / 否则→HomeView。
  // 零案件也统一落到 HomeView 空库态,避免「工作台」和旧 EmptyState 两套首屏表达分裂。
  const litigationBody =
    view === "detail" && civilCases.some((c) => c.id === selectedId) ? (
      <CaseView cases={civilCases} domain="civil" {...caseViewCommonProps} />
    ) : (
      <HomeDropZone onImportPath={handleDropImport}>
        <HomeView
          mode="civil"
          cases={civilCases}
          userDisplayName={userDisplayName}
          onPickCase={(caseId) => {
            void openCaseFromHome(caseId, "civil");
          }}
          onImport={handleImport}
          onDeleteCase={handleDeleteCaseById}
          onDeleteCases={handleDeleteCases}
          onCloseArchive={(caseId) => void applyCaseLifecycle(caseId, "close_archive")}
        onRestoreCase={(caseId) => void applyCaseLifecycle(caseId, "restore")}
          onImportFolder={handleCalendarImport}
          networkStatus={networkStatus}
          configWarnings={homeStatusWarnings}
          onOpenSettings={() => openSettingsTab("brain")}
          onOpenCriminalModule={() => {
            void setActiveModuleSafe("criminal");
          }}
          onOpenCivilModule={() => {
            void setActiveModuleSafe("litigation");
          }}
          onOpenExecutionModule={() => {
            void setActiveModuleSafe("execution");
          }}
        />
      </HomeDropZone>
    );

  // 刑事模块:复刻诉讼框架,只显示刑事案件;空态文案不同(案件靠自动识别归类,非"从未导入")。
  const criminalBody =
    criminalCases.length === 0 && !loading ? (
      <HomeDropZone onImportPath={handleDropImport}>
        <main className="flex h-full w-full flex-col items-center justify-center bg-background px-6">
          <div className="w-full max-w-md text-center">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              刑事案件
            </h1>
            <p className="mt-3 text-sm text-muted-foreground">
              还没有识别到刑事案件
            </p>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground/80">
              导入案件文件夹后,系统会按案号(含「刑」)、罪名(含「罪」)、起诉书 / 公诉 /
              被告人等刑事专属信息自动把刑事案件归到这里;民事 / 诉讼案件请在「诉讼」标签查看。
            </p>
            <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              刑事模块仍在 Beta,自动归类和分析结论请以人工复核为准。
            </p>
            <div className="mt-8 flex justify-center">
              <button
                type="button"
                onClick={handleImport}
                className="inline-flex items-center gap-2 rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
              >
                导入案件文件夹
              </button>
            </div>
          </div>
        </main>
      </HomeDropZone>
    ) : view === "detail" &&
      criminalCases.some((c) => c.id === selectedId) ? (
      <CaseView
        cases={criminalCases}
        domain="criminal"
        {...caseViewCommonProps}
      />
    ) : (
      <HomeDropZone onImportPath={handleDropImport}>
        <HomeView
          mode="criminal"
          cases={criminalCases}
          userDisplayName={userDisplayName}
          onPickCase={(caseId) => {
            void openCaseFromHome(caseId, "criminal");
          }}
          onImport={handleImport}
          onDeleteCase={handleDeleteCaseById}
          onDeleteCases={handleDeleteCases}
          onCloseArchive={(caseId) => void applyCaseLifecycle(caseId, "close_archive")}
        onRestoreCase={(caseId) => void applyCaseLifecycle(caseId, "restore")}
          onImportFolder={handleCalendarImport}
          networkStatus={networkStatus}
          configWarnings={homeStatusWarnings}
          onOpenSettings={() => openSettingsTab("brain")}
          onOpenCriminalModule={() => {
            void setActiveModuleSafe("criminal");
          }}
          onOpenCivilModule={() => {
            void setActiveModuleSafe("litigation");
          }}
          onOpenExecutionModule={() => {
            void setActiveModuleSafe("execution");
          }}
        />
      </HomeDropZone>
    );

  return (
    <div className="flex h-full w-full flex-col bg-background">
      {/* 顶部工作台入口 + 七模块 tab + 右侧 DeepSeek 余额 */}
      <ModuleTabs
        active={activeModule}
        onSwitch={setActiveModuleSafe}
        onGoHome={goWorkspaceHome}
        rightSlot={
          <>
            {showDeepSeekChip && <DeepSeekBalanceChip />}
            <FeedbackButton />
          </>
        }
      />

      {/* 模块内容区(flex-1 + min-h-0 让子模块能正常滚动) */}
      <div className="min-h-0 flex-1">
        {activeModule === "workspace" && workspaceBody}
        {activeModule === "litigation" && litigationBody}
        {activeModule === "criminal" && criminalBody}
        {activeModule === "execution" && (
          <ExecutionModule
            onCalculateInterest={(prefill) => {
              setToolsRoute((r) => ({ tool: "interest", interestPrefill: prefill, sentencingPrefill: null, nonce: r.nonce + 1 }));
              setActiveModuleSafe("tools");
            }}
          />
        )}
        {activeModule === "income" && <IncomeModule />}
        {activeModule === "todos" && <TodoBoard cases={cases} />}
        {activeModule === "transaction" && <TransactionModule />}
        {activeModule === "tools" && (
          <ToolsModule
            initialTool={toolsRoute.tool}
            interestPrefill={toolsRoute.interestPrefill}
            sentencingPrefill={toolsRoute.sentencingPrefill}
            routeNonce={toolsRoute.nonce}
          />
        )}
        {activeModule === "memory" && (
          <MemoryView cases={cases} initialCaseId={selectedId} />
        )}
        {activeModule === "team" && <TeamModule />}
        {activeModule === "settings" && (
          <div className="h-full overflow-auto bg-background">
            <SettingsModal
              mode="page"
              initialTab={settingsInitialTab}
              onDirtyChange={setSettingsDirty}
              onClose={refreshUserDisplayName}
              onSaved={refreshUserDisplayName}
            />
          </div>
        )}
        {/* 私人专属顶层 tab(双轨发布模型;开源仓接缝返回 [] → 此分支永不命中) */}
        {getPrivateTopTabs().map(
          (t) =>
            activeModule === t.id && (
              <div
                key={t.id}
                className="h-full overflow-auto bg-background px-8 py-6"
              >
                <div className="mx-auto w-full max-w-5xl">{t.render()}</div>
              </div>
            ),
        )}
      </div>

      {/* 全局弹窗 / 浮层 — 跨模块共享 */}
      {/* 源文件看板 Phase 1:源文件查看器抽屉(MD/原件双视图) */}
      {viewerDoc && selectedCase && (
        <SourceDocumentViewerDrawer
          doc={viewerDoc}
          caseFolder={selectedCase.source_folder}
          initialPage={viewerTargetPage}
          onClose={() => {
            setViewerDoc(null);
            setViewerTargetPage(null);
          }}
          onRename={async (docId, name) => {
            try {
              await setDocumentDisplayName(docId, name);
              // 立即更新打开中的查看器标题(reload 拿的是新数组,viewerDoc 仍指旧对象)
              setViewerDoc((prev) =>
                prev && prev.id === docId
                  ? {
                      ...prev,
                      display_name: name,
                      display_name_source: name ? "user" : null,
                    }
                  : prev,
              );
              await handleReloadCase();
            } catch (e) {
              toast(`重命名失败:${e}`, "error");
            }
          }}
        />
      )}
      {previewDoc &&
        (() => {
          // 2026-05-31 · 抽取成功的非文本原件(PDF/扫描件/docx)→ 预览「处理后文本」(extracted_text_path),
          // 不再开原始 PDF;AI 产物 / 原生 .md/.txt 仍看原文件本身(它本就是要展示/编辑/导出的内容)。
          const nativeText = /\.(md|markdown|txt)$/i.test(previewDoc.filename);
          const showExtracted =
            !previewDoc.is_ai_artifact &&
            !nativeText &&
            previewDoc.extraction_status === "done" &&
            !!previewDoc.extracted_text_path;
          const previewPath = showExtracted
            ? previewDoc.extracted_text_path!
            : previewDoc.source_path;
          const previewFilename = showExtracted
            ? `${previewDoc.filename} · 处理后文本`
            : previewDoc.filename;
          return (
            <MarkdownModal
              path={previewPath}
              filename={previewFilename}
              badge={
                previewDoc.is_ai_artifact
                  ? "AI 产物"
                  : showExtracted
                    ? "处理后文本(OCR/抽取)"
                    : (previewDoc.category ?? undefined)
              }
              onClose={() => setPreviewDoc(null)}
          /* 2026-05-27 V0.1.13+:AI 生成的 artifact(LLM 全局抽 / chat)给导出 HTML/Word 能力。
             非 AI 原文件(诉状、合同等)不出导出按钮 — 没意义。 */
          exportMd={
            previewDoc.is_ai_artifact
              ? {
                  mdPath: previewDoc.source_path,
                  title: previewDoc.filename.replace(/\.(md|html?|txt)$/i, ""),
                  // V0.3:只有 save_artifact 正式文书(source='chat_artifact')走「Word(法律格式)」;
                  // 分析类 AI 产物(source='chat')走普通 Word/HTML(法律排版套不上分析报告)。
                  filing:
                    previewDoc.source === "chat_artifact"
                      ? { docId: previewDoc.id }
                      : undefined,
                }
              : undefined
          }
          /* V0.3:AI 写的材料(source='chat' 分析产物 / 'chat_artifact' 起草文书)都能「✏️ 进行编辑」
             → 进 Milkdown 写作模式。**只认这两类 app 自有文档**,不给 scanner 标记的用户原文件
             开编辑(write_editor_doc 原地覆写 source_path,会改用户文件 → 数据丢失)。报告/执行
             模块预览不传 onEdit(只读)。 */
          onEdit={
            previewDoc.source === "chat" ||
            previewDoc.source === "chat_artifact"
              ? () => handleOpenEditor(previewDoc)
              : undefined
          }
            />
          );
        })()}
      {reportModalCase?.case_report_path && (
        <MarkdownModal
          path={reportModalCase.case_report_path}
          filename={`${reportModalCase.name} · 案件分析报告.md`}
          badge="LLM 全局抽"
          onClose={() => setReportModalCase(null)}
          exportCase={{ id: reportModalCase.id, name: reportModalCase.name }}
        />
      )}
      {/* 2026-05-25 V0.1.8 · 左下角版本号 chip + 启动检测发现新版本时弹的更新提示 */}
      {appVer && (
        <VersionChip
          version={appVer}
          updateInfo={updateInfo}
          onCheck={(info) => {
            setUpdateInfo(info);
            // 手动点 chip 三种反馈:有更新弹 dialog / 失败 toast / 已最新 toast
            if (info.has_update) {
              setShowUpdateDialog(true);
            } else if (info.error) {
              toast(`检查更新失败:${info.error}`, "error");
            } else {
              toast(`已是最新版本 v${info.current}`, "success");
            }
          }}
        />
      )}
      {materialPreflight && (
        <MaterialPreflightDialog
          preflight={materialPreflight}
          busy={loading}
          onConfirm={confirmMaterialPreflight}
          onCancel={() => setMaterialPreflight(null)}
        />
      )}

      {showUpdateDialog && updateInfo && updateInfo.has_update && (
        <UpdateAvailableDialog
          info={updateInfo}
          onClose={() => setShowUpdateDialog(false)}
        />
      )}
      {justUpdated && (
        <UpdateSuccessDialog
          version={justUpdated.version}
          notes={justUpdated.notes}
          onClose={() => setJustUpdated(null)}
        />
      )}
      {/* 进度条:诉讼 / 刑事 模块详情页 + 当前案件匹配时显示(刑事 tab 同样要有抽取进度,见坑 #20) */}
      {progress &&
        (activeModule === "litigation" || activeModule === "criminal") &&
        view === "detail" &&
        progress.case_id === selectedId && (
          <ProgressBanner
            progress={progress}
            ocrSub={ocrSub && ocrSub.case_id === selectedId ? ocrSub : null}
            minimized={progressMinimized}
            onToggleMinimize={() => setProgressMinimized((v) => !v)}
            onClose={() => {
              setProgress(null);
              setOcrSub(null);
            }}
          />
        )}
      <OnboardingWizard
        open={showOnboarding}
        onComplete={() => {
          setShowOnboarding(false);
          refreshUserDisplayName();
        }}
      />

    </div>
  );
}

/**
 * 2026-05-25 V0.1.7:对外的默认导出加 RunningTaskProvider 包裹,
 * 让全局任务锁状态在 App 任何子组件都能访问(useRunningTask hook)。
 */
function AppWithProviders() {
  return (
    <RunningTaskProvider>
      <App />
      <RunningTaskOverlay />
      <ToastViewport />
    </RunningTaskProvider>
  );
}

export default AppWithProviders;
