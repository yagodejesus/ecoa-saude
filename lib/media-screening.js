// Heuristic media screening of Ecoa Saúde (22 hand-crafted indicators).
// Not validated: since v1.1.0 the interface shows no label or score from it.
// The raw values are returned by the API only when MEDIA_SCREENING_RESEARCH=true,
// and eval/media-eval.js uses this module to evaluate it on labelled images.
"use strict";
const sharp = require("sharp");

async function detectAIInImageFallback(imagePath) {
  try {
    const image = sharp(imagePath);
    const metadata = await image.metadata();
    
    // 1. ANÁLISE DE METADADOS (EXIF)
    const hasExif = metadata.exif ? true : false;
    const exifScore = hasExif ? -0.20 : 0.32;
    
    // 2. EXTRAIR DADOS BRUTOS
    const { data, info } = await image
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha() // [v1.0.0] garante RGBA: o laço abaixo assume 4 canais por pixel
      .raw()
      .toBuffer({ resolveWithObject: true });
    
    const width = info.width;
    const height = info.height;
    const pixels = data.length / 4; // RGBA
    
    // ========== ANÁLISES AVANÇADAS ==========
    
    let lowFreqEnergy = 0, highFreqEnergy = 0, totalGradient = 0;
    let bloomHalos = 0, uniformContrast = 0;
    let localEntropy = 0, inconsistentLighting = 0;
    let overSmoothing = 0, edgeArtifacts = 0;
    let colorBanding = 0;
    
    // 🔴 [NOVO] Coletar coordenadas dos rastros de IA (para marcar bolinhas)
    const anomalyPoints = [];
    
    // Criar histograma local para entropia
    let localHistogram = {};
    
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = (y * width + x) * 4;
        const center = (data[idx] + data[idx+1] + data[idx+2]) / 3;
        const centerKey = Math.floor(center / 10).toString();
        localHistogram[centerKey] = (localHistogram[centerKey] || 0) + 1;
        
        // Calcular gradientes (detecção de bordas)
        const idxRight = (y * width + (x + 1)) * 4;
        const idxDown = ((y + 1) * width + x) * 4;
        const idxDiag = ((y + 1) * width + (x + 1)) * 4;
        const idxLeft = (y * width + (x - 1)) * 4;
        const idxUp = ((y - 1) * width + x) * 4;
        
        const right = (data[idxRight] + data[idxRight+1] + data[idxRight+2]) / 3;
        const down = (data[idxDown] + data[idxDown+1] + data[idxDown+2]) / 3;
        const diag = (data[idxDiag] + data[idxDiag+1] + data[idxDiag+2]) / 3;
        const left = (data[idxLeft] + data[idxLeft+1] + data[idxLeft+2]) / 3;
        const up = (data[idxUp] + data[idxUp+1] + data[idxUp+2]) / 3;
        
        const gradX = Math.abs(right - center);
        const gradY = Math.abs(down - center);
        const gradXneg = Math.abs(left - center);
        const gradYneg = Math.abs(up - center);
        const gradDiag = Math.abs(diag - center);
        
        const grad = Math.sqrt(gradX * gradX + gradY * gradY);
        const gradSum = gradX + gradY + gradXneg + gradYneg;
        
        totalGradient += grad;
        if (grad < 10) lowFreqEnergy += grad;
        if (grad > 30) highFreqEnergy += grad;
        
        // 7. DETECÇÃO DE BLOOM/HALO (Mais preciso)
        if (center > 200 && grad > 25 && gradDiag < 5 && gradSum > 50) {
          bloomHalos++;
          if (anomalyPoints.length < 2000) anomalyPoints.push({ x: x/width, y: y/height, type: 'bloom' });
        }
        
        // 8. DETECÇÃO DE CONTRASTE UNIFORME
        if (Math.abs(gradX - gradY) < 2 && Math.abs(gradX - gradXneg) < 2 && grad > 5) {
          uniformContrast++;
        }
        
        // 9. DETECÇÃO DE OVER-SMOOTHING (Bilateral Filter Artifacts)
        // Transições suaves mas abruptas ao mesmo tempo
        if (grad > 10 && grad < 25 && Math.abs(gradX - gradY) < 1) {
          overSmoothing++;
        }
        
        // 10. INCONSISTÊNCIAS DE LUZ (Sombras não naturais)
        // Detectar se sombras vêm de múltiplas direções
        if (gradX > 15 && gradY > 15 && gradDiag > 10 && center < 100) {
          inconsistentLighting++;
          if (anomalyPoints.length < 2000) anomalyPoints.push({ x: x/width, y: y/height, type: 'light' });
        }
        
        // 11. ARTEFATOS DE BORDA (AI tem bordas muito perfeitas)
        if (grad > 50 && (Math.abs(gradX - gradY) < 3) && (Math.abs(gradX - gradDiag) < 3)) {
          edgeArtifacts++;
          if (anomalyPoints.length < 2000) anomalyPoints.push({ x: x/width, y: y/height, type: 'edge' });
        }
        
        // 12. DETECÇÃO DE BANDING EM CORES (Mais sensível)
        const r = data[idx] / 255;
        const g = data[idx+1] / 255;
        const b = data[idx+2] / 255;
        const rRight = data[idxRight] / 255;
        const gRight = data[idxRight+1] / 255;
        const bRight = data[idxRight+2] / 255;
        
        if (Math.abs(r - rRight) < 0.02 && Math.abs(g - gRight) < 0.02 && Math.abs(b - bRight) < 0.02) {
          colorBanding++;
        }
      }
    }
    
    // Calcular entropia local (indicador de complexidade)
    let entropy = 0;
    const totalPixelsLocal = (width - 2) * (height - 2);
    for (const count of Object.values(localHistogram)) {
      const p = count / totalPixelsLocal;
      if (p > 0) entropy -= p * Math.log2(p);
    }
    
    // AI geradas têm entropia muito baixa (repetitivas)
    const entropyScore = entropy < 4.5 ? 0.20 : -0.10;
    
    const avgGradient = totalGradient / totalPixelsLocal;
    const totalFreq = lowFreqEnergy + highFreqEnergy;
    const freqRatio = totalFreq > 0 ? highFreqEnergy / totalFreq : 0.5;
    const bloomRatio = bloomHalos / totalPixelsLocal;
    const contrastUniformity = uniformContrast / totalPixelsLocal;
    const overSmoothingRatio = overSmoothing / totalPixelsLocal;
    const lightInconsistencyRatio = inconsistentLighting / totalPixelsLocal;
    const edgeArtifactRatio = edgeArtifacts / totalPixelsLocal;
    const bandingRatio = colorBanding / totalPixelsLocal;
    
    const freqScore = freqRatio < 0.20 ? 0.25 : -0.14;
    const gradientScore = avgGradient < 12 ? 0.20 : -0.12;
    const bloomScore = bloomRatio > 0.10 ? 0.20 : -0.08;
    const contrastScore = contrastUniformity > 0.40 ? 0.18 : -0.06;
    const overSmoothScore = overSmoothingRatio > 0.12 ? 0.18 : -0.06;
    const lightScore = lightInconsistencyRatio > 0.08 ? 0.16 : -0.06;
    const edgeScore = edgeArtifactRatio > 0.05 ? 0.15 : -0.05;
    const bandScore = bandingRatio > 0.25 ? 0.15 : -0.05;
    
    // 4. ANÁLISE DE RUÍDO (VARIÂNCIA DE PIXEL)
    let brightness = 0;
    for (let i = 0; i < data.length; i += 4) {
      brightness += (data[i] + data[i+1] + data[i+2]) / 3;
    }
    brightness = brightness / pixels / 255;
    
    const mean = brightness;
    let variance = 0;
    for (let i = 0; i < data.length; i += 4) {
      const pix = (data[i] + data[i+1] + data[i+2]) / 3 / 255;
      variance += Math.pow(pix - mean, 2);
    }
    variance = Math.sqrt(variance / pixels);
    
    const varianceScore = variance < 0.10 ? 0.24 : -0.12;
    
    // 5. DETECÇÃO DE TRANSIÇÕES ABRUPTAS
    let edgeCount = 0, smoothCount = 0;
    for (let i = 4; i < data.length - 4; i += 4) {
      const curr = (data[i] + data[i+1] + data[i+2]) / 3;
      const prev = (data[i-4] + data[i-3] + data[i-2]) / 3;
      const diff = Math.abs(curr - prev);
      
      if (diff > 50) edgeCount++;
      if (diff < 5) smoothCount++;
    }
    
    const edgeRatio = edgeCount / (data.length / 4);
    const smoothRatio = smoothCount / (data.length / 4);
    
    const edgeScoreBasic = edgeRatio < 0.06 ? 0.16 : -0.07;
    const smoothScore = smoothRatio > 0.42 ? 0.16 : -0.07;
    
    // 6. ANÁLISE DE DISTRIBUIÇÃO DE COR (RGB + HSV)
    let rTotal = 0, gTotal = 0, bTotal = 0;
    let saturationTotal = 0;
    
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] / 255;
      const g = data[i+1] / 255;
      const b = data[i+2] / 255;
      
      rTotal += r;
      gTotal += g;
      bTotal += b;
      
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max > 0 ? (max - min) / max : 0;
      saturationTotal += sat;
    }
    
    const rMean = rTotal / pixels;
    const gMean = gTotal / pixels;
    const bMean = bTotal / pixels;
    const avgSaturation = saturationTotal / pixels;
    
    let rVar = 0, gVar = 0, bVar = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] / 255;
      const g = data[i+1] / 255;
      const b = data[i+2] / 255;
      
      rVar += Math.pow(r - rMean, 2);
      gVar += Math.pow(g - gMean, 2);
      bVar += Math.pow(b - bMean, 2);
    }
    rVar = Math.sqrt(rVar / pixels);
    gVar = Math.sqrt(gVar / pixels);
    bVar = Math.sqrt(bVar / pixels);
    
    const colorUniformity = Math.abs(rVar - gVar) + Math.abs(gVar - bVar);
    const colorScore = colorUniformity < 0.04 ? 0.16 : -0.06;
    const saturationScore = avgSaturation > 0.68 ? 0.14 : -0.05;
    
    // 7. DETECÇÃO DE PADRÕES REPETITIVOS
    let repetitivePixels = 0;
    for (let i = 8; i < data.length; i += 4) {
      const curr = (data[i] + data[i+1] + data[i+2]) / 3;
      const prev1 = (data[i-4] + data[i-3] + data[i-2]) / 3;
      const prev2 = (data[i-8] + data[i-7] + data[i-6]) / 3;
      
      if (Math.abs(curr - prev1) < 1.5 && Math.abs(prev1 - prev2) < 1.5) {
        repetitivePixels++;
      }
    }
    
    const repetitiveRatio = repetitivePixels / (data.length / 4);
    const repetitiveScore = repetitiveRatio > 0.32 ? 0.14 : -0.06;
    
    // 8. FORMATO DE ARQUIVO
    const formatScore = (metadata.format === 'png' || metadata.format === 'webp') ? 0.08 : -0.02;
    
    // ========== TÉCNICAS 13-17: NOVO-RADICAIS (V3 OTIMIZADO) ==========
    
    // 13. DETECÇÃO DE MÃOS/DEDOS ANÔMALOS
    let skinPixels = 0, skinAnomalies = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i+1];
      const b = data[i+2];
      
      if (r > 95 && g > 40 && b > 20 && r > b && r > g) {
        skinPixels++;
        
        if (i % (width * 4) > 4 && i % (width * 4) < width * 4 - 4) {
          const leftR = data[i - 4];
          const rightR = data[i + 4];
          const downR = data[i + width * 4];
          
          if (Math.abs(r - leftR) < 2 && Math.abs(r - rightR) < 2 && Math.abs(r - downR) < 2) {
            skinAnomalies++;
          }
        }
      }
    }
    const handAnomalyRatio = skinPixels > 0 ? skinAnomalies / skinPixels : 0;
    const handScore = handAnomalyRatio > 0.05 ? 0.25 : -0.05; // V3: Threshold reduzido 3x
    
    // 14. ANÁLISE DE REFLEXOS PERFEITOS
    let brightPixels = 0, perfectReflections = 0;
    for (let i = 0; i < data.length; i += 4) {
      const brightness = (data[i] + data[i+1] + data[i+2]) / 3;
      
      if (brightness > 200) {
        brightPixels++;
        
        if (i % (width * 4) > 10 && i % (width * 4) < width * 4 - 10) {
          const leftB = (data[i-4] + data[i-3] + data[i-2]) / 3;
          const rightB = (data[i+4] + data[i+5] + data[i+6]) / 3;
          
          if (Math.abs(leftB - brightness) < 5 && Math.abs(rightB - brightness) < 5) {
            perfectReflections++;
          }
        }
      }
    }
    const reflectionRatio = brightPixels > 0 ? perfectReflections / brightPixels : 0;
    const reflectScore = reflectionRatio > 0.03 ? 0.20 : -0.05; // V3: Threshold reduzido 6x
    
    // 15. DETECÇÃO DE PATCHES/INSIGNIAS ARTIFICIAIS
    let patchCount = 0;
    for (let y = 10; y < height - 10; y += 5) {
      for (let x = 10; x < width - 10; x += 5) {
        const idx = (y * width + x) * 4;
        let consistency = 0;
        
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (y + dy >= 0 && y + dy < height && x + dx >= 0 && x + dx < width) {
              const nidx = ((y + dy) * width + (x + dx)) * 4;
              const diff = Math.abs(data[idx] - data[nidx]) + 
                           Math.abs(data[idx+1] - data[nidx+1]) + 
                           Math.abs(data[idx+2] - data[nidx+2]);
              
              if (diff < 15) consistency++;
            }
          }
        }
        
        if (consistency > 20) patchCount++;
      }
    }
    const artifactPatchRatio = patchCount / Math.max(1, ((width - 20) / 5) * ((height - 20) / 5));
    const patchScore = artifactPatchRatio > 0.02 ? 0.18 : -0.04; // V3: Threshold reduzido 5x
    
    // 16. ANÁLISE DE CONSISTÊNCIA DE MATERIAL
    let inconsistencies = 0;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx+1];
        const b = data[idx+2];
        
        const brightness = (r + g + b) / 3;
        const saturation = Math.max(r, g, b) - Math.min(r, g, b);
        
        const rightIdx = idx + 4;
        if (x + 1 < width) {
          const rb = data[rightIdx];
          const gb = data[rightIdx+1];
          const bb = data[rightIdx+2];
          
          const brightB = (rb + gb + bb) / 3;
          const satB = Math.max(rb, gb, bb) - Math.min(rb, gb, bb);
          
          if (Math.abs(brightness - brightB) > 50 && Math.abs(saturation - satB) > 30) {
            inconsistencies++;
          }
        }
      }
    }
    const materialInconsistencyRatio = inconsistencies / (width * height);
    const materialScore = materialInconsistencyRatio > 0.015 ? 0.18 : -0.04; // V3: Threshold reduzido 3x
    
    // 17. DETECÇÃO DE BORDAS ANÔMALAS
    let anomalousEdges = 0, totalEdgesStrong = 0;
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = (y * width + x) * 4;
        const curr = (data[idx] + data[idx+1] + data[idx+2]) / 3;
        
        const right = (data[idx+4] + data[idx+5] + data[idx+6]) / 3;
        const downIdx = (y+1)*width*4 + x*4;
        const down = (data[downIdx] + data[downIdx+1] + data[downIdx+2]) / 3;
        
        const gradX = Math.abs(right - curr);
        const gradY = Math.abs(down - curr);
        const grad = Math.sqrt(gradX * gradX + gradY * gradY);
        
        if (grad > 60) {
          totalEdgesStrong++;
          
          if (Math.abs(gradX - gradY) < 5) {
            anomalousEdges++;
          }
        }
      }
    }
    const anomalousEdgeRatio = totalEdgesStrong > 0 ? anomalousEdges / totalEdgesStrong : 0;
    const edgeAnomalyScore = anomalousEdgeRatio > 0.02 ? 0.20 : -0.05; // V3: Threshold reduzido 15x
    
    // ========== CÁLCULO FINAL ==========
    let aiProbability = 0.5;
    
    // Scores primários (mais peso)
    aiProbability += exifScore;           // -0.20 a +0.32
    aiProbability += freqScore;           // -0.14 a +0.25
    aiProbability += gradientScore;       // -0.12 a +0.20
    aiProbability += bloomScore;          // -0.08 a +0.20
    aiProbability += contrastScore;       // -0.06 a +0.18
    aiProbability += varianceScore;       // -0.12 a +0.24
    
    // Scores secundários (meio peso)
    aiProbability += overSmoothScore;     // -0.06 a +0.18 [NOVO]
    aiProbability += lightScore;          // -0.06 a +0.16 [NOVO]
    aiProbability += edgeScore;           // -0.05 a +0.15
    aiProbability += edgeScoreBasic;      // -0.07 a +0.16
    aiProbability += smoothScore;         // -0.07 a +0.16
    aiProbability += colorScore;          // -0.06 a +0.16
    aiProbability += saturationScore;     // -0.05 a +0.14
    
    // Scores terciários (menos peso)
    aiProbability += bandScore;           // -0.05 a +0.15
    aiProbability += entropyScore;        // -0.10 a +0.20 [NOVO]
    aiProbability += repetitiveScore;     // -0.06 a +0.14
    aiProbability += formatScore;         // -0.02 a +0.08
    
    // 🔴 SCORES V3 NOVO-RADICAIS (TÉCNICAS 13-17)
    aiProbability += handScore;           // -0.05 a +0.25 [NOVO V3]
    aiProbability += reflectScore;        // -0.05 a +0.20 [NOVO V3]
    aiProbability += patchScore;          // -0.04 a +0.18 [NOVO V3]
    aiProbability += materialScore;       // -0.04 a +0.18 [NOVO V3]
    aiProbability += edgeAnomalyScore;    // -0.05 a +0.20 [NOVO V3]
    
    aiProbability = Math.min(1, Math.max(0, aiProbability));
    
    // Log ultra-detalhado
    const techniquesLog = `├─ EXIF: ${hasExif ? '✓' : '✗'} (${exifScore > 0 ? '⚠️' : '✓'})
      ├─ Frequência: ${freqRatio.toFixed(3)} (${freqScore > 0 ? '⚠️' : '✓'})
      ├─ Gradiente: ${avgGradient.toFixed(2)} (${gradientScore > 0 ? '⚠️' : '✓'})
      ├─ Bloom/Halo: ${bloomRatio.toFixed(3)} (${bloomScore > 0 ? '⚠️' : '✓'})
      ├─ Contraste: ${contrastUniformity.toFixed(3)} (${contrastScore > 0 ? '⚠️' : '✓'})
      ├─ Over-Smooth: ${overSmoothingRatio.toFixed(3)} (${overSmoothScore > 0 ? '⚠️' : '✓'}) [NEW]
      ├─ Luz Incons.: ${lightInconsistencyRatio.toFixed(3)} (${lightScore > 0 ? '⚠️' : '✓'}) [NEW]
      ├─ Variância: ${variance.toFixed(3)} (${varianceScore > 0 ? '⚠️' : '✓'})
      ├─ Entropia: ${entropy.toFixed(2)} (${entropyScore > 0 ? '⚠️' : '✓'}) [NEW]
      ├─ Bordas: ${edgeRatio.toFixed(3)} (${edgeScoreBasic > 0 ? '⚠️' : '✓'})
      ├─ Suavidade: ${smoothRatio.toFixed(3)} (${smoothScore > 0 ? '⚠️' : '✓'})
      ├─ RGB: ${colorUniformity.toFixed(3)} (${colorScore > 0 ? '⚠️' : '✓'})
      ├─ Saturação: ${avgSaturation.toFixed(3)} (${saturationScore > 0 ? '⚠️' : '✓'})
      ├─ Banding: ${bandingRatio.toFixed(3)} (${bandScore > 0 ? '⚠️' : '✓'})
      ├─ Repetição: ${repetitiveRatio.toFixed(3)} (${repetitiveScore > 0 ? '⚠️' : '✓'})
      ├─ Mãos Anomalas: ${handAnomalyRatio.toFixed(3)} (${handScore > 0 ? '⚠️' : '✓'}) [V3]
      ├─ Reflexos: ${reflectionRatio.toFixed(3)} (${reflectScore > 0 ? '⚠️' : '✓'}) [V3]
      ├─ Patches: ${artifactPatchRatio.toFixed(3)} (${patchScore > 0 ? '⚠️' : '✓'}) [V3]
      ├─ Material: ${materialInconsistencyRatio.toFixed(3)} (${materialScore > 0 ? '⚠️' : '✓'}) [V3]
      └─ Bordas Anom.: ${anomalousEdgeRatio.toFixed(3)} (${edgeAnomalyScore > 0 ? '⚠️' : '✓'}) [V3]`;
    
    console.log(`[IA Detection] Triagem heurística (22 indicadores, limiares não calibrados):
      ${techniquesLog}
      └─ Resultado: ${aiProbability.toFixed(3)} → ${aiProbability > 0.75 ? '🚨🚨 CERTEZA AI' : aiProbability > 0.68 ? '🚨 PROVÁVEL AI' : aiProbability > 0.55 ? '⚠️ SUSPEITO' : '✓ PARECE REAL'}`
    );
    
    // 🔴 [NOVO] Clusterizar pontos de anomalia em poucas "bolinhas" representativas
    // Agrupa pontos próximos em uma grade e pega os clusters mais densos
    function clusterAnomalies(points, maxDots = 12) {
      if (!points.length) return [];
      const gridSize = 12; // dividir imagem em grade 12x12
      const cells = {};
      for (const p of points) {
        const gx = Math.floor(p.x * gridSize);
        const gy = Math.floor(p.y * gridSize);
        const key = `${gx},${gy}`;
        if (!cells[key]) cells[key] = { sumX: 0, sumY: 0, count: 0, types: {} };
        cells[key].sumX += p.x;
        cells[key].sumY += p.y;
        cells[key].count++;
        cells[key].types[p.type] = (cells[key].types[p.type] || 0) + 1;
      }
      // Ordenar células por densidade e pegar as top N
      const sorted = Object.values(cells).sort((a, b) => b.count - a.count).slice(0, maxDots);
      const maxCount = sorted[0]?.count || 1;
      return sorted.map(c => {
        const dominantType = Object.entries(c.types).sort((a, b) => b[1] - a[1])[0][0];
        return {
          x: parseFloat((c.sumX / c.count).toFixed(4)),
          y: parseFloat((c.sumY / c.count).toFixed(4)),
          intensity: parseFloat((c.count / maxCount).toFixed(2)),
          type: dominantType
        };
      });
    }
    const aiTraceDots = clusterAnomalies(anomalyPoints, 12);
    
    
    return {
      aiProbability: parseFloat(aiProbability.toFixed(3)), // escore heurístico, não probabilidade calibrada
      label: aiProbability > 0.75 ? 'ai_generated' : aiProbability > 0.68 ? 'ai_generated' : aiProbability > 0.55 ? 'suspicious' : 'authentic',
      isAI: aiProbability > 0.68,
      source: 'heuristic_v3',
      noiseScore: parseFloat(variance.toFixed(3)),
      artifactScore: parseFloat((1 - edgeRatio).toFixed(3)),
      // 🔴 [NOVO] Coordenadas dos rastros de IA (bolinhas)
      aiTraceDots: aiTraceDots,
      // 🔴 [NOVO] Breakdown COMPLETO de todas as técnicas ativadas
      techniques: {
        "01_EXIF": { score: exifScore, value: hasExif ? 'presente' : 'ausente', status: exifScore > 0 ? '⚠️ IA' : '✓ OK' },
        "02_Frequência": { score: freqScore, value: freqRatio.toFixed(3), threshold: '< 0.20', status: freqScore > 0 ? '⚠️ IA' : '✓ OK' },
        "03_Gradiente": { score: gradientScore, value: avgGradient.toFixed(2), threshold: '< 12', status: gradientScore > 0 ? '⚠️ IA' : '✓ OK' },
        "04_Bloom_Halo": { score: bloomScore, value: (bloomRatio * 100).toFixed(2) + '%', threshold: '> 10%', status: bloomScore > 0 ? '⚠️ IA' : '✓ OK' },
        "05_Contraste": { score: contrastScore, value: (contrastUniformity * 100).toFixed(2) + '%', threshold: '> 40%', status: contrastScore > 0 ? '⚠️ IA' : '✓ OK' },
        "06_Variância": { score: varianceScore, value: variance.toFixed(3), threshold: '< 0.10', status: varianceScore > 0 ? '⚠️ IA' : '✓ OK' },
        "07_Over-Smooth": { score: overSmoothScore, value: (overSmoothingRatio * 100).toFixed(2) + '%', threshold: '> 12%', status: overSmoothScore > 0 ? '⚠️ IA' : '✓ OK' },
        "08_Luz_Inconsist": { score: lightScore, value: (lightInconsistencyRatio * 100).toFixed(2) + '%', threshold: '> 8%', status: lightScore > 0 ? '⚠️ IA' : '✓ OK' },
        "09_Artifacts": { score: edgeScore, value: (edgeArtifactRatio * 100).toFixed(2) + '%', threshold: '> 5%', status: edgeScore > 0 ? '⚠️ IA' : '✓ OK' },
        "10_Bordas": { score: edgeScoreBasic, value: (edgeRatio * 100).toFixed(2) + '%', threshold: '< 6%', status: edgeScoreBasic > 0 ? '⚠️ IA' : '✓ OK' },
        "11_Suavidade": { score: smoothScore, value: (smoothRatio * 100).toFixed(2) + '%', threshold: '> 42%', status: smoothScore > 0 ? '⚠️ IA' : '✓ OK' },
        "12_RGB": { score: colorScore, value: (colorUniformity * 100).toFixed(2) + '%', threshold: 'alto', status: colorScore > 0 ? '⚠️ IA' : '✓ OK' },
        "13_Mãos_Anomalas": { score: handScore, value: (handAnomalyRatio * 100).toFixed(2) + '%', threshold: '> 5%', status: handScore > 0 ? '⚠️ IA' : '✓ OK' },
        "14_Reflexos_Perfeitos": { score: reflectScore, value: (reflectionRatio * 100).toFixed(2) + '%', threshold: '> 3%', status: reflectScore > 0 ? '⚠️ IA' : '✓ OK' },
        "15_Patches": { score: patchScore, value: (artifactPatchRatio * 100).toFixed(2) + '%', threshold: '> 2%', status: patchScore > 0 ? '⚠️ IA' : '✓ OK' },
        "16_Material_Inconsist": { score: materialScore, value: (materialInconsistencyRatio * 100).toFixed(2) + '%', threshold: '> 1.5%', status: materialScore > 0 ? '⚠️ IA' : '✓ OK' },
        "17_Bordas_Anomalas": { score: edgeAnomalyScore, value: (anomalousEdgeRatio * 100).toFixed(2) + '%', threshold: '> 2%', status: edgeAnomalyScore > 0 ? '⚠️ IA' : '✓ OK' },
        "18_Saturação": { score: saturationScore, value: (avgSaturation * 100).toFixed(2) + '%', threshold: 'uniforme', status: saturationScore > 0 ? '⚠️ IA' : '✓ OK' },
        "19_Banding": { score: bandScore, value: (bandingRatio * 100).toFixed(2) + '%', threshold: '> 25%', status: bandScore > 0 ? '⚠️ IA' : '✓ OK' },
        "20_Entropia": { score: entropyScore, value: entropy.toFixed(2), threshold: 'baixa', status: entropyScore > 0 ? '⚠️ IA' : '✓ OK' },
        "21_Repetição": { score: repetitiveScore, value: (repetitiveRatio * 100).toFixed(2) + '%', threshold: 'alto', status: repetitiveScore > 0 ? '⚠️ IA' : '✓ OK' },
        "22_Formato": { score: formatScore, value: 'análise', threshold: 'tipo', status: formatScore > 0 ? '⚠️ IA' : '✓ OK' }
      },
      details: {
        freqRatio: parseFloat(freqRatio.toFixed(3)),
        variance: parseFloat(variance.toFixed(3)),
        entropy: parseFloat(entropy.toFixed(2)),
        overSmoothing: parseFloat(overSmoothingRatio.toFixed(3)),
        lightInconsistency: parseFloat(lightInconsistencyRatio.toFixed(3)),
        hasExif
      },
      // 🔴 [NOVO] Logs das técnicas para exibição no HTML
      techniquesLog: techniquesLog
    };
  } catch (e) {
    console.error("[IA Detection] Erro na análise ultra-avançada:", e.message);
    return {
      aiProbability: 0.5,
      label: 'error',
      isAI: false,
      source: 'heuristic_v3_error'
    };
  }
}

module.exports = { detectAIInImageFallback };
