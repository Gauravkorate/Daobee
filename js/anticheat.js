(() => {
  'use strict';

  /**
   * Single-Voice Anti-Cheat DSP Engine
   * Detects multi-speaker overlap, mic tapping/blowing/clipping, and synthetic tone playback
   * during live loudness battles so only a genuine single human voice counts.
   */
  class DaobeeAntiCheat {
    constructor() {
      this.reset();
    }

    reset() {
      this.violationSeconds = 0;
      this.cleanSeconds = 0;
      this.integrityScore = 100;
      this.disqualified = false;
      this.disqualifyReason = '';
      this.lastWarningCode = '';
      this.lastWarningText = '';
    }

    /**
     * Evaluates one audio frame.
     * @param {Float32Array} timeData - Time-domain waveform samples [-1, 1]
     * @param {Float32Array} freqDbData - Magnitude spectrum in dB (from getFloatFrequencyData)
     * @param {number} sampleRate - AudioContext sample rate (e.g. 48000)
     * @param {number} currentDb - Computed SPL-mapped dB for this frame
     * @param {number} dt - Frame delta time in seconds
     */
    analyzeFrame(timeData, freqDbData, sampleRate, currentDb, dt) {
      if (this.disqualified) {
        return {
          validForPeak: false,
          warning: true,
          reasonCode: this.lastWarningCode || 'disqualified',
          reasonText: this.disqualifyReason,
          integrityScore: 0,
          disqualified: true,
        };
      }

      // Only run strict voice-integrity checks when sound reaches vocal activity (>= 48 dB)
      if (!timeData || !freqDbData || !sampleRate || currentDb < 48) {
        this.violationSeconds = Math.max(0, this.violationSeconds - dt * 0.65);
        this.integrityScore = Math.round(clamp(100 - (this.violationSeconds / 1.6) * 100, 0, 100));
        return {
          validForPeak: true,
          warning: false,
          reasonCode: '',
          reasonText: '',
          integrityScore: this.integrityScore,
          disqualified: false,
          metrics: {
            clipRatio: 0,
            subBassRatio: 0,
            vocalBandRatio: 0,
            lowVocalRatio: 0,
            spectralFlatness: 0,
            dominantHz: 0,
            spikeSharpness: 0,
            clarity: 0,
            harmonicCount: 0,
            competingPeaks: 0,
          },
        };
      }

      // 1. Check hard clipping / physical mic tapping
      let clipCount = 0;
      for (let i = 0; i < timeData.length; i += 1) {
        if (Math.abs(timeData[i]) >= 0.96) clipCount += 1;
      }
      const clipRatio = clipCount / timeData.length;

      // 2. Spectral band analysis:
      //    - sub-bass rumble/wind (0-95 Hz)
      //    - vocal-fold fundamental band (85-650 Hz)
      //    - full human vocal band (100-3400 Hz)
      //    - high-frequency hiss/clicks (3400-8000 Hz)
      const binHz = sampleRate / (freqDbData.length * 2);
      const subMaxBin = Math.min(freqDbData.length - 1, Math.floor(95 / binHz));
      const lowVocalMinBin = Math.max(1, Math.floor(85 / binHz));
      const lowVocalMaxBin = Math.min(freqDbData.length - 2, Math.floor(650 / binHz));
      const voiceMinBin = Math.max(1, Math.floor(100 / binHz));
      const voiceMaxBin = Math.min(freqDbData.length - 2, Math.floor(3400 / binHz));
      const highMaxBin = Math.min(freqDbData.length - 1, Math.floor(8000 / binHz));
      const peakSearchMaxBin = voiceMaxBin;

      let subEnergy = 0;
      for (let b = 1; b <= subMaxBin; b += 1) {
        subEnergy += Math.pow(10, clamp(freqDbData[b], -120, 0) / 10);
      }

      let lowVocalEnergy = 0;
      for (let b = lowVocalMinBin; b <= lowVocalMaxBin; b += 1) {
        lowVocalEnergy += Math.pow(10, clamp(freqDbData[b], -120, 0) / 10);
      }

      let voiceEnergy = 0;
      let logPowerSum = 0;
      let voiceBinCount = 0;
      let dominantBin = voiceMinBin;
      let dominantDb = -120;

      for (let b = voiceMinBin; b <= voiceMaxBin; b += 1) {
        const db = clamp(freqDbData[b], -120, 0);
        const linPower = Math.pow(10, db / 10);
        voiceEnergy += linPower;
        logPowerSum += Math.log(linPower + 1e-12);
        voiceBinCount += 1;
        if (b <= peakSearchMaxBin && db > dominantDb) {
          dominantDb = db;
          dominantBin = b;
        }
      }

      let highEnergy = 0;
      for (let b = voiceMaxBin + 1; b <= highMaxBin; b += 1) {
        highEnergy += Math.pow(10, clamp(freqDbData[b], -120, 0) / 10);
      }

      const totalLowMid = subEnergy + voiceEnergy + 1e-12;
      const totalBand = subEnergy + voiceEnergy + highEnergy + 1e-12;
      const subBassRatio = subEnergy / totalLowMid;
      const vocalBandRatio = voiceEnergy / totalBand;
      const lowVocalRatio = lowVocalEnergy / (lowVocalEnergy + voiceEnergy + 1e-12);
      const arithMean = voiceEnergy / Math.max(1, voiceBinCount);
      const geomMean = Math.exp(logPowerSum / Math.max(1, voiceBinCount));
      const spectralFlatness = clamp(geomMean / (arithMean + 1e-12), 0, 1);

      // 3. Synthetic / pure-tone playback check (unnaturally sharp single-bin spike)
      const leftNeighbor = clamp(freqDbData[Math.max(voiceMinBin, dominantBin - 2)], -120, 0);
      const rightNeighbor = clamp(freqDbData[Math.min(peakSearchMaxBin, dominantBin + 2)], -120, 0);
      const neighborAvg = (leftNeighbor + rightNeighbor) * 0.5;
      const spikeSharpness = dominantDb - neighborAvg;

      // 4. Autocorrelation pitch clarity across human vocal fundamentals (85 Hz - 750 Hz)
      const clarity = computePitchClarity(timeData, sampleRate, 85, 750);

      // 5. Collect strong spectral peaks across 100-3400 Hz, then find the single
      // harmonic series (dominant peak may be the 1st-5th harmonic of true fundamental)
      // that explains the most of them. Leftover peaks belong to other voices/sources.
      const dominantHz = dominantBin * binHz;
      const peaks = [];
      for (let b = Math.max(voiceMinBin + 2, 2); b < peakSearchMaxBin - 1; b += 1) {
        const db = clamp(freqDbData[b], -120, 0);
        if (db < dominantDb - 10) continue;
        if (
          db >= clamp(freqDbData[b - 1], -120, 0) && db >= clamp(freqDbData[b + 1], -120, 0) &&
          db >= clamp(freqDbData[b - 2], -120, 0) && db >= clamp(freqDbData[b + 2], -120, 0)
        ) {
          peaks.push(b * binHz);
        }
      }

      let harmonicCount = 0;
      let competingInharmonicPeaks = 0;
      let bestFit = -1;
      for (let k = 1; k <= 5; k += 1) {
        const f0 = dominantHz / k;
        if (f0 < 85) break;
        let fit = 0;
        for (const hz of peaks) {
          if (Math.abs(hz - dominantHz) < 28 || isHarmonicOf(hz, f0, 0.065)) fit += 1;
        }
        if (fit > bestFit) {
          bestFit = fit;
          harmonicCount = fit;
          competingInharmonicPeaks = peaks.length - fit;
        }
      }
      if (bestFit < 0) {
        harmonicCount = 0;
        competingInharmonicPeaks = 0;
      }

      let reasonCode = '';
      let reasonText = '';

      if (clipRatio > 0.14 || (subBassRatio > 0.58 && currentDb > 58)) {
        reasonCode = 'mic-tamper';
        reasonText = 'Mic blowing or tapping detected — use your real voice!';
      } else if (dominantHz > 750 && lowVocalRatio < 0.16 && harmonicCount <= 2) {
        reasonCode = 'whistle';
        reasonText = 'Whistling detected — speak and shout with your real voice!';
      } else if (spikeSharpness > 20 && clarity > 0.88 && harmonicCount <= 1 && competingInharmonicPeaks === 0) {
        reasonCode = 'synthetic-audio';
        reasonText = 'Speaker or synthetic tone detected — use your real voice!';
      } else if (competingInharmonicPeaks >= 3 && clarity < 0.72) {
        reasonCode = 'multi-voice';
        reasonText = 'Multiple voices detected — only 1 player allowed!';
      } else if (vocalBandRatio < 0.40 && clarity < 0.35) {
        reasonCode = 'non-voice';
        reasonText = 'Non-voice sound detected — shout with your voice!';
      } else if (clarity < 0.26 || (spectralFlatness > 0.55 && clarity < 0.42)) {
        reasonCode = 'whisper';
        reasonText = 'Whispering or breath noise does not count — shout out loud!';
      }

      if (reasonCode) {
        const penaltyScale = (reasonCode === 'whisper' || reasonCode === 'non-voice') ? 0.35 : 1;
        this.violationSeconds += dt * penaltyScale;
        this.cleanSeconds = 0;
        this.lastWarningCode = reasonCode;
        this.lastWarningText = reasonText;
      } else {
        this.cleanSeconds += dt;
        this.violationSeconds = Math.max(0, this.violationSeconds - dt * 0.75);
      }

      this.integrityScore = Math.round(clamp(100 - (this.violationSeconds / 1.6) * 100, 0, 100));

      if (this.violationSeconds >= 1.6) {
        this.disqualified = true;
        this.disqualifyReason = this.lastWarningText || 'Audio integrity violation detected.';
      }

      return {
        validForPeak: !reasonCode,
        warning: Boolean(reasonCode),
        reasonCode,
        reasonText: reasonCode ? reasonText : this.lastWarningText,
        integrityScore: this.integrityScore,
        disqualified: this.disqualified,
        metrics: {
          clipRatio: Number(clipRatio.toFixed(4)),
          subBassRatio: Number(subBassRatio.toFixed(4)),
          vocalBandRatio: Number(vocalBandRatio.toFixed(4)),
          lowVocalRatio: Number(lowVocalRatio.toFixed(4)),
          spectralFlatness: Number(spectralFlatness.toFixed(3)),
          dominantHz: Math.round(dominantHz),
          spikeSharpness: Number(spikeSharpness.toFixed(2)),
          clarity: Number(clarity.toFixed(4)),
          harmonicCount,
          competingPeaks: competingInharmonicPeaks,
        },
      };
    }
  }

  function isHarmonicOf(freqHz, fundamentalHz, tolerance) {
    if (fundamentalHz <= 0) return false;
    const ratio = freqHz / fundamentalHz;
    const nearest = Math.round(ratio);
    return nearest >= 1 && nearest <= 14 && Math.abs(ratio - nearest) / nearest <= tolerance;
  }

  function computePitchClarity(samples, sampleRate, minHz, maxHz) {
    const minLag = Math.max(16, Math.floor(sampleRate / maxHz));
    const maxLag = Math.min(Math.floor(samples.length / 2), Math.floor(sampleRate / minHz));
    if (maxLag <= minLag) return 0;

    let energy = 0;
    const windowLen = Math.floor(samples.length / 2);
    for (let i = 0; i < windowLen; i += 1) {
      energy += samples[i] * samples[i];
    }
    if (energy < 1e-6) return 0;

    let bestCorr = 0;
    for (let lag = minLag; lag <= maxLag; lag += 2) {
      let corr = 0;
      let lagEnergy = 0;
      for (let i = 0; i < windowLen; i += 1) {
        const a = samples[i];
        const b = samples[i + lag];
        corr += a * b;
        lagEnergy += b * b;
      }
      const denom = Math.sqrt(energy * (lagEnergy + 1e-9));
      const norm = denom > 0 ? corr / denom : 0;
      if (norm > bestCorr) bestCorr = norm;
    }
    return clamp(bestCorr, 0, 1);
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  window.DaobeeAntiCheat = DaobeeAntiCheat;
})();
