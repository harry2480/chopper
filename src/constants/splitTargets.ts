// 分割後のファイルを投入する先ごとのサイズ制限。
// limitBytes はサービス側の上限（これを超えたパートは作らない）、
// targetMB（MiB）は分割個数の見積もりに使う値で、VBR やヘッダー分の余裕を持たせてある。
export type SplitTargetId = 'notebooklm' | 'muse';

export interface SplitTarget {
  id: SplitTargetId;
  label: string;
  limitLabel: string;
  limitBytes: number;
  targetMB: number;
}

export const SPLIT_TARGETS: Record<SplitTargetId, SplitTarget> = {
  notebooklm: {
    id: 'notebooklm',
    label: 'NotebookLM',
    limitLabel: '200MB',
    // 従来どおりの値（195MiB 目安・200MiB 上限）を保つ
    limitBytes: 200 * 1024 * 1024,
    targetMB: 195,
  },
  muse: {
    id: 'muse',
    label: 'Muse',
    limitLabel: '25MB',
    // 「25MB」が 10^6 と 2^20 のどちらでも収まるよう、小さいほうを上限にする
    limitBytes: 25 * 1000 * 1000,
    targetMB: 22,
  },
};

const STORAGE_KEY = 'splitTarget';

// プライベートモード等で localStorage が使えない場合は NotebookLM を既定にする
export const loadSplitTarget = (): SplitTargetId => {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return v === 'muse' || v === 'notebooklm' ? v : 'notebooklm';
  } catch {
    return 'notebooklm';
  }
};

export const saveSplitTarget = (id: SplitTargetId) => {
  try {
    window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // 保存できなくても動作は続ける
  }
};
