import { useState, useRef, useCallback } from 'react';
import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile } from '@ffmpeg/util';
import { splitAudioFile } from '../utils/audioSplitter';
import { getFFmpeg } from '../utils/ffmpegLoader';
import { convertToMp3, isMp3 } from '../utils/mp3Converter';

// 入力を時間で numParts 等分し、各パートを -c copy で切り出す。
const cutIntoParts = async (
  ffmpeg: FFmpeg,
  inputFileName: string,
  extension: string,
  duration: number,
  numParts: number,
  mimeType: string,
  progressStart: number,
  onProgress: (progress: number) => void,
): Promise<Blob[]> => {
  const results: Blob[] = [];
  const partDuration = duration / numParts;
  console.log('Splitting into', numParts, 'parts of', partDuration, 'seconds each');

  for (let i = 0; i < numParts; i++) {
    const outputFile = `output_${i + 1}.${extension}`;
    const startTime = i * partDuration;
    const endTime = Math.min((i + 1) * partDuration, duration);
    const actualDuration = endTime - startTime;
    if (actualDuration <= 0) continue;

    // 1パートでも欠けると音声の一部が失われるため、失敗したら分割全体を失敗にする
    try {
      const exitCode = await ffmpeg.exec([
        '-i', inputFileName,
        '-ss', startTime.toString(),
        '-t', actualDuration.toString(),
        '-c', 'copy',
        '-avoid_negative_ts', 'make_zero',
        '-y',
        outputFile
      ]);
      if (exitCode !== 0) throw new Error(`パート${i + 1}の切り出しに失敗しました (exit ${exitCode})`);

      const dataArray = new Uint8Array(await ffmpeg.readFile(outputFile) as ArrayBuffer);
      if (dataArray.byteLength === 0) throw new Error(`パート${i + 1}が空でした`);
      results.push(new Blob([dataArray], { type: mimeType }));
      console.log(`Part ${i + 1} created, size:`, dataArray.byteLength);
      onProgress(progressStart + (i + 1) / numParts * (100 - progressStart));
    } finally {
      await ffmpeg.deleteFile(outputFile).catch(() => {});
    }
  }
  return results;
};

// サイズ指定の分割。-c copy は時間で切るため VBR 等で目安を超えることがあり、
// 上限 (limitBytes) を超えたパートがあれば個数を増やして切り直す。
const MAX_SPLIT_ATTEMPTS = 5;
const splitBySize = async (
  ffmpeg: FFmpeg,
  inputFileName: string,
  extension: string,
  duration: number,
  fileSize: number,
  maxSizeMB: number,
  limitBytes: number,
  mimeType: string,
  progressStart: number,
  onProgress: (progress: number) => void,
): Promise<Blob[]> => {
  let numParts = Math.max(1, Math.ceil(fileSize / (maxSizeMB * 1024 * 1024)));
  for (let attempt = 1; attempt <= MAX_SPLIT_ATTEMPTS; attempt++) {
    const parts = await cutIntoParts(ffmpeg, inputFileName, extension, duration, numParts, mimeType, progressStart, onProgress);
    const largest = parts.reduce((max, b) => Math.max(max, b.size), 0);
    if (parts.length === 0 || largest <= limitBytes) return parts;

    const next = Math.max(numParts + 1, Math.ceil(numParts * largest / (limitBytes * 0.95)));
    console.warn(`Part of ${largest} bytes exceeds limit ${limitBytes}; retrying with ${next} parts`);
    numParts = next;
  }
  throw new Error(`${(limitBytes / 1000 / 1000).toFixed(0)}MB以下に分割できませんでした`);
};

export const useFFmpeg = () => {
  const [isLoading, setIsLoading] = useState(false);
  const [progress, setProgress] = useState(0);
  const ffmpegRef = useRef<FFmpeg | null>(null);
  // FFmpeg 自身の進捗(0-100)を全体進捗のどの範囲に割り当てるか。
  // 例: MP3変換フェーズは 0-40%、分割フェーズは 40-100%。
  const progressRangeRef = useRef({ start: 0, end: 100 });

  const loadFFmpeg = useCallback(async () => {
    if (ffmpegRef.current) return ffmpegRef.current;

    setIsLoading(true);
    try {
      const ffmpeg = await getFFmpeg();

      // Throttle progress updates to reduce UI stuttering
      let lastProgressUpdate = 0;
      ffmpeg.on('progress', ({ progress }) => {
        const now = Date.now();
        const ratio = Math.min(1, Math.max(0, progress));
        const { start, end } = progressRangeRef.current;
        const progressValue = Math.round(start + ratio * (end - start));

        // Update progress at most every 100ms or for significant changes
        if (now - lastProgressUpdate > 100 || progressValue === 100) {
          lastProgressUpdate = now;
          setProgress(progressValue);
        }
      });

      ffmpegRef.current = ffmpeg;
      return ffmpeg;
    } finally {
      setIsLoading(false); // ハング/失敗時にローディング状態を必ず解除
    }
  }, []);

  const getDuration = async (ffmpeg: FFmpeg, fileName: string): Promise<number> => {
    let duration = 0;
    
    // Capture FFmpeg logs to extract duration
    const logs: string[] = [];
    const collectLog = ({ message }: { message: string }) => {
      logs.push(message);
    };
    ffmpeg.on('log', collectLog);

    try {
      // Run ffmpeg -i to get file info (this will "fail" but give us metadata)
      await ffmpeg.exec(['-i', fileName]);
    } catch {
      // Expected to fail, but logs will contain duration info
    }

    // Parse duration from logs
    for (const log of logs) {
      const durationMatch = log.match(/Duration: (\d+):(\d+):(\d+)\.(\d+)/);
      if (durationMatch) {
        const hours = parseInt(durationMatch[1]);
        const minutes = parseInt(durationMatch[2]);
        const seconds = parseInt(durationMatch[3]);
        const milliseconds = parseInt(durationMatch[4]);
        duration = hours * 3600 + minutes * 60 + seconds + milliseconds / 100;
        break;
      }
    }

    // Clear the log listener（共有インスタンスなのでリスナーを残さない）
    ffmpeg.off('log', collectLog);

    if (duration > 0) {
      return duration;
    }

    // Fallback: estimate based on typical audio bitrates
    console.warn('Could not determine duration, using estimation');
    return 3600; // Default to 1 hour
  };

  const splitAudio = useCallback(async (
    file: File | Blob,
    mode: 'size' | 'count',
    options: { maxSize?: number; limitBytes?: number; count?: number }
  ): Promise<Blob[]> => {
    setIsLoading(true);
    setProgress(0);
    progressRangeRef.current = { start: 0, end: 100 };

    // Use a working file variable since the parameter is const
    let workingFile: File | Blob = file;

    // 出力を MP3 に統一するため、MP3/WAV 以外（動画・webm・ogg・m4a 等）は
    // 分割前に MP3 へ変換する。NotebookLM は webm を扱えないため。
    const sourceName = file instanceof File ? file.name.toLowerCase() : '';
    const isWavSource = sourceName.endsWith('.wav') || file.type === 'audio/wav' || file.type === 'audio/x-wav';

    if (!isMp3(file) && !isWavSource) {
      console.log('Non-MP3 input detected, converting to MP3...');
      try {
        await loadFFmpeg();
        // 変換は全体の 0-40%、分割は 40-100% に割り当てる。
        progressRangeRef.current = { start: 0, end: 40 };
        workingFile = await convertToMp3(file);
        setProgress(40);
        console.log('MP3 conversion complete, file size:', workingFile.size);
      } catch (conversionError) {
        progressRangeRef.current = { start: 0, end: 100 };
        console.error('MP3 conversion failed:', conversionError);
        setIsLoading(false);
        throw new Error(`音声をMP3に変換できませんでした: ${conversionError instanceof Error ? conversionError.message : String(conversionError)}`);
      }
    }

    // 以降の FFmpeg 進捗は分割フェーズとして扱う。
    const progressStart = workingFile === file ? 0 : 40;
    progressRangeRef.current = { start: progressStart, end: 100 };

    const limitBytes = options.limitBytes ?? Infinity;
    const fileName = workingFile instanceof File ? workingFile.name : 'audio';
    const lowerName = fileName.toLowerCase();
    const isWav = lowerName.endsWith('.wav');
    const isSmallFile = workingFile.size < 100 * 1024 * 1024;

    console.log('Split request:', { fileName, fileType: file.type, fileSize: file.size, mode, options });

    // 小さい WAV は Web Audio API で分割する（大きいとメモリ不足でクラッシュするため FFmpeg へ）
    if (isSmallFile && isWav) {
      try {
        console.log('Using Web Audio API...');
        const result = await splitAudioFile(workingFile, mode, options, (progress) => {
          setProgress(progress);
        });
        const largest = result.reduce((max, b) => Math.max(max, b.size), 0);
        if (mode !== 'size' || largest <= limitBytes) {
          console.log('Web Audio API split completed:', result.length, 'parts');
          setIsLoading(false);
          return result;
        }
        console.warn(`Web Audio part of ${largest} bytes exceeds limit ${limitBytes}, falling back to FFmpeg`);
      } catch (webAudioError) {
        console.warn('Web Audio API failed, trying FFmpeg.wasm...', webAudioError);
      }
    }

    // 失敗時も入力を MEMFS から消せるよう try の外で保持する
    let cleanupFFmpeg: FFmpeg | null = null;
    const dotIndex = fileName.lastIndexOf('.');
    const extension = dotIndex >= 0 ? fileName.substring(dotIndex + 1) : (workingFile.type === 'audio/mpeg' ? 'mp3' : 'wav');
    const inputFileName = `input.${extension}`;
    try {
      const ffmpeg = await loadFFmpeg();
      cleanupFFmpeg = ffmpeg;

      console.log('Writing file to FFmpeg:', inputFileName);
      await ffmpeg.writeFile(inputFileName, await fetchFile(workingFile));

      const duration = await getDuration(ffmpeg, inputFileName);
      console.log('Audio duration:', duration, 'seconds');

      let results: Blob[] = [];
      if (mode === 'size' && options.maxSize) {
        results = await splitBySize(ffmpeg, inputFileName, extension, duration, workingFile.size, options.maxSize, limitBytes, workingFile.type, progressStart, setProgress);
      } else if (mode === 'count' && options.count) {
        results = await cutIntoParts(ffmpeg, inputFileName, extension, duration, options.count, workingFile.type, progressStart, setProgress);
      }

      console.log('FFmpeg split completed, total parts:', results.length);
      setIsLoading(false);
      return results;
    } catch (ffmpegError) {
      console.error('FFmpeg split failed:', ffmpegError);
      setIsLoading(false);
      const ffmpegErrorMessage = ffmpegError instanceof Error ? ffmpegError.message : String(ffmpegError);
      throw new Error(`音声ファイルの分割に失敗しました。\nエラー: ${ffmpegErrorMessage}`);
    } finally {
      // 連続処理（複数ファイル）でメモリFSに残らないよう、成功・失敗どちらでも入力を削除
      await cleanupFFmpeg?.deleteFile(inputFileName).catch(() => {});
    }
  }, [loadFFmpeg]);

  return {
    splitAudio,
    isLoading,
    progress
  };
};