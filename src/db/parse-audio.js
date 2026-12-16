// music-metadata's parseFile, with a second pass for the few files whose
// length the first one leaves out (an MP3 of variable bitrate without a
// Xing / VBRI header): `duration: true` counts the frames, which reads the
// whole file, so only those files pay for it.

import { parseFile } from 'music-metadata';

export async function parseAudioFile(filePath, options = {}) {
  const parsed = await parseFile(filePath, options);
  if (parsed.format.duration) { return parsed; }
  try {
    const { format } = await parseFile(filePath, { ...options, duration: true, skipCovers: true });
    if (format.duration) { parsed.format = format; }
  } catch (_e) { /* the first pass stands */ }
  return parsed;
}
