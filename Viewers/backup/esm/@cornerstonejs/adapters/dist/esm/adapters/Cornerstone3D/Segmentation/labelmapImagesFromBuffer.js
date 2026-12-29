import { triggerEvent, eventTarget, imageLoader, utilities as coreUtilities } from '@cornerstonejs/core';
import { utilities as utilities$1 } from '@cornerstonejs/tools';
import { data, normalizers, utilities } from 'dcmjs';
import ndarray from 'ndarray';
import checkOrientation from '../../helpers/checkOrientation.js';
import { getValidOrientations, getSegmentMetadata, unpackPixelData, calculateCentroid, readFromUnpackedChunks, alignPixelDataWithSourceData, getSegmentIndex } from '../../Cornerstone/Segmentation_4X.js';
import { compactMergeSegmentDataWithoutInformationLoss } from './compactMergeSegData.js';
import { Events } from '../../enums/Events.js';
import { findSourceImageIds } from './sourceFrames.js';

const DicomMessage = data.DicomMessage,
  DicomMetaDictionary = data.DicomMetaDictionary;
const Normalizer = normalizers.Normalizer;
const decode = utilities.compression.decode;
const updateSegmentsOnFrame = _ref => {
  let segmentsOnFrame = _ref.segmentsOnFrame,
    imageIdIndex = _ref.imageIdIndex,
    segmentIndex = _ref.segmentIndex;
  if (!segmentsOnFrame[imageIdIndex]) {
    segmentsOnFrame[imageIdIndex] = [];
  }
  segmentsOnFrame[imageIdIndex].push(segmentIndex);
};
const updateSegmentsPixelIndices = _ref2 => {
  let segmentsPixelIndices = _ref2.segmentsPixelIndices,
    segmentIndex = _ref2.segmentIndex,
    imageIdIndex = _ref2.imageIdIndex,
    indexCache = _ref2.indexCache;
  if (!segmentsPixelIndices.has(segmentIndex)) {
    segmentsPixelIndices.set(segmentIndex, {});
  }
  const segmentIndexObject = segmentsPixelIndices.get(segmentIndex);
  segmentIndexObject[imageIdIndex] = indexCache;
  segmentsPixelIndices.set(segmentIndex, segmentIndexObject);
};

const RLE_LOSSLESS = '1.2.840.10008.1.2.5';

// OHIF-AI: fast path for the common DICOM-SEG layout: uncompressed 1-bit BINARY frames in the source
// images' own orientation. Returns null for anything else, and the original loader below handles it.
//
// It does not return labelMapImages. It returns each segment's non-empty frames, still packed, as
// `segmentFrames`, and buildBlocksFromSegmentFrames writes them straight into per-segment blocks with
// `writeFrame`. That saves creating full-length layers only to cut them up again.
// `createLabelMapImages()` still builds the original loader's layers, voxel for voxel, on demand.
//
// It reads the packed bits directly, skipping empty bytes, instead of expanding every frame to one
// byte per voxel; it indexes the frames once instead of searching them for every segment/slice pair;
// and it finds overlapping segments in a single pass.
//
// Centroids differ in two cases, both on purpose: non-square images (the original divides by Rows
// where it needs Columns) and segments without voxels (the original returns NaN; omitted here).
async function loadPackedBinarySegmentation({ multiframe, transferSyntaxUID, referencedImageIds, metadataProvider, validOrientations, tolerance, sourceImageIds }) {
  const { Rows, Columns, SegmentationType, SegmentSequence, SharedFunctionalGroupsSequence, PerFrameFunctionalGroupsSequence } = multiframe;
  const sliceLength = Rows * Columns;
  if (SegmentationType !== 'BINARY' || transferSyntaxUID === RLE_LOSSLESS || !Array.isArray(PerFrameFunctionalGroupsSequence)) {
    return null;
  }
  const frameBytes = Math.ceil(sliceLength / 8);
  const frameCount = PerFrameFunctionalGroupsSequence.length;
  const packed = new Uint8Array(Array.isArray(multiframe.PixelData) ? multiframe.PixelData[0] : multiframe.PixelData);
  const frameStride = getFrameStride(packed.length, sliceLength, frameCount);
  if (!frameStride) {
    return null;
  }

  // Pass 1: index frames by segment and slice. Nothing is allocated in the cache until this succeeds.
  const segmentCount = Array.isArray(SegmentSequence) ? SegmentSequence.length : 1;
  const imageIdIndices = new Map(referencedImageIds.map((imageId, i) => [imageId, i]));
  const sharedOrientation = SharedFunctionalGroupsSequence.PlaneOrientationSequence?.ImageOrientationPatient;
  const framesBySegment = Array.from({ length: segmentCount + 1 }, () => new Map());
  for (let frame = 0; frame < frameCount; frame++) {
    const orientation = sharedOrientation || PerFrameFunctionalGroupsSequence[frame].PlaneOrientationSequence?.ImageOrientationPatient || validOrientations[0];
    const segmentIndex = getSegmentIndex(multiframe, frame);
    if (!coreUtilities.isEqual(orientation, validOrientations[0], tolerance) || !(segmentIndex >= 1 && segmentIndex <= segmentCount)) {
      return null;
    }
    const imageId = sourceImageIds[frame];
    if (!imageId) {
      continue;
    }
    const imageIndex = imageIdIndices.get(imageId);
    const sourceImage = metadataProvider.get('instance', imageId);
    // Two frames for the same segment and slice are ambiguous: leave them to the original loader.
    if (Rows !== sourceImage?.Rows || Columns !== sourceImage?.Columns || framesBySegment[segmentIndex].has(imageIndex)) {
      return null;
    }
    framesBySegment[segmentIndex].set(imageIndex, frame * frameStride);
  }

  // Pass 2: give each segment to the first layer it does not overlap, and measure its centroid.
  const layers = [];
  const segmentFrames = new Map();
  const segmentsOnFrame = [];
  const centroids = new Map();
  for (let segmentIndex = 1; segmentIndex <= segmentCount; segmentIndex++) {
    const frames = [];
    for (const [imageIndex, offset] of framesBySegment[segmentIndex]) {
      const bits = packed.subarray(offset, offset + frameBytes);
      if (!isEmptyFrame(bits)) {
        frames.push({ imageIndex, bits });
      }
    }
    segmentFrames.set(segmentIndex, frames);
    let layer = layers.find(({ occupied }) => !frames.some(({ imageIndex, bits }) => occupied[imageIndex] && framesOverlap(bits, occupied[imageIndex])));
    if (!layer) {
      layer = { segments: [], occupied: [] };
      layers.push(layer);
    }
    layer.segments.push(segmentIndex);

    const total = { count: 0, x: 0, y: 0, z: 0, world: [0, 0, 0] };
    for (const { imageIndex, bits } of frames) {
      const taken = layer.occupied[imageIndex];
      layer.occupied[imageIndex] = taken ? bits.map((byte, i) => byte | taken[i]) : bits;
      (segmentsOnFrame[imageIndex] ||= []).push(segmentIndex);

      const plane = metadataProvider.get('imagePlaneModule', referencedImageIds[imageIndex]);
      if (!plane?.rowCosines) {
        continue;
      }
      const sums = sumPackedFrame(bits, Columns);
      total.count += sums.count;
      total.x += sums.x;
      total.y += sums.y;
      total.z += sums.count * imageIndex;
      for (let axis = 0; axis < 3; axis++) {
        total.world[axis] += sums.count * plane.imagePositionPatient[axis] + sums.x * plane.rowCosines[axis] * plane.columnPixelSpacing + sums.y * plane.columnCosines[axis] * plane.rowPixelSpacing;
      }
    }
    if (total.count > 0) {
      const { count, world } = total;
      centroids.set(segmentIndex, {
        image: { x: Math.floor(total.x / count), y: Math.floor(total.y / count), z: Math.floor(total.z / count) },
        world: { x: world[0] / count, y: world[1] / count, z: world[2] / count },
        count
      });
    }

    throttledTriggerLoadProgressEvent(Math.round(segmentIndex / segmentCount * 100));
    // Let the browser repaint between segments.
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  const firstLayerImageIndices = layers.map(({ occupied }) => occupied.findIndex(Boolean)).filter(index => index >= 0);
  return {
    referencedImageIds,
    segmentFrames,
    writeFrame: writePackedFrame,
    firstSegmentedImageIndex: firstLayerImageIndices[0],
    createLabelMapImages: () => layers.map(({ segments }) => {
      const images = referencedImageIds.map(imageId => imageLoader.createAndCacheDerivedLabelmapImage(imageId));
      segments.forEach(segmentIndex => segmentFrames.get(segmentIndex).forEach(({ imageIndex, bits }) => {
        writePackedFrame(bits, images[imageIndex].getPixelData(), segmentIndex);
      }));
      return images;
    }),
    segmentsOnFrame,
    centroids,
    overlappingSegments: layers.length > 1
  };
}

// Plain loops: these run over every byte of the SEG, where callbacks are several times slower.
function isEmptyFrame(bits) {
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] !== 0) {
      return false;
    }
  }
  return true;
}
function framesOverlap(a, b) {
  for (let i = 0; i < a.length; i++) {
    if ((a[i] & b[i]) !== 0) {
      return true;
    }
  }
  return false;
}

// Bytes from the start of one packed frame to the next, or undefined when frames do not start on a
// byte boundary or the length fits no known layout (the original loader handles those).
//
// DICOM packs 1-bit frames back to back with no gap. Some newer Cornerstone3D versions started each
// frame on a new 8- or 16-bit boundary instead (cornerstone3D #3166); that only shows, and only
// matters, when Rows * Columns is not a multiple of 8 (or of 16).
function getFrameStride(length, sliceLength, frameCount) {
  const toEven = bytes => bytes + bytes % 2;
  const frameBytes = Math.ceil(sliceLength / 8);
  if (length > toEven(Math.ceil(sliceLength * frameCount / 8))) {
    const stride = [frameBytes, toEven(frameBytes)].find(bytes => length === bytes * frameCount || length === toEven(bytes * frameCount));
    if (stride) {
      console.warn('SEG PixelData is not packed continuously, as DICOM requires. Reading it with every frame padded to ' + stride + ' bytes.');
      return stride;
    }
  }
  return sliceLength % 8 === 0 && length >= frameBytes * frameCount ? frameBytes : undefined;
}

// Writes `value` for every set bit, least significant bit first.
function writePackedFrame(bits, target, value) {
  for (let i = 0; i < bits.length; i++) {
    const byte = bits[i];
    if (byte === 0) {
      continue;
    }
    for (let bit = 0, index = i * 8; bit < 8 && index < target.length; bit++, index++) {
      if (byte >> bit & 1) {
        target[index] = value;
      }
    }
  }
}

// Returns the number of set bits and the sums of their columns and rows.
function sumPackedFrame(bits, Columns) {
  let count = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < bits.length; i++) {
    const byte = bits[i];
    if (byte === 0) {
      continue;
    }
    for (let bit = 0; bit < 8; bit++) {
      if (byte >> bit & 1) {
        const index = i * 8 + bit;
        const column = index % Columns;
        count++;
        x += column;
        y += (index - column) / Columns;
      }
    }
  }
  return { count, x, y };
}
async function createLabelmapsFromBufferInternal(referencedImageIds, arrayBuffer, metadataProvider, options) {
  const _options$tolerance = options.tolerance,
    tolerance = _options$tolerance === void 0 ? 1e-3 : _options$tolerance,
    _options$TypedArrayCo = options.TypedArrayConstructor,
    TypedArrayConstructor = _options$TypedArrayCo === void 0 ? Uint8Array : _options$TypedArrayCo,
    _options$maxBytesPerC = options.maxBytesPerChunk,
    maxBytesPerChunk = _options$maxBytesPerC === void 0 ? 199000000 : _options$maxBytesPerC;
  const dicomData = DicomMessage.readFile(arrayBuffer);
  const dataset = DicomMetaDictionary.naturalizeDataset(dicomData.dict);
  dataset._meta = DicomMetaDictionary.namifyDataset(dicomData.meta);
  const multiframe = Normalizer.normalizeToDataset([dataset]);
  const imagePlaneModule = metadataProvider.get('imagePlaneModule', referencedImageIds[0]);
  const generalSeriesModule = metadataProvider.get('generalSeriesModule', referencedImageIds[0]);
  const SeriesInstanceUID = generalSeriesModule.seriesInstanceUID;
  if (!imagePlaneModule) {
    console.warn('Insufficient metadata, imagePlaneModule missing.');
  }
  // OHIF-AI: a source with no plane gets the identity orientation; the SEG then lies on its pixel grid.
  const ImageOrientationPatient = !imagePlaneModule?.rowCosines ? [1, 0, 0, 0, 1, 0] : Array.isArray(imagePlaneModule.rowCosines) ? [...imagePlaneModule.rowCosines, ...imagePlaneModule.columnCosines] : [imagePlaneModule.rowCosines.x, imagePlaneModule.rowCosines.y, imagePlaneModule.rowCosines.z, imagePlaneModule.columnCosines.x, imagePlaneModule.columnCosines.y, imagePlaneModule.columnCosines.z];
  const validOrientations = getValidOrientations(ImageOrientationPatient);
  const segMetadata = getSegmentMetadata(multiframe, SeriesInstanceUID);
  const TransferSyntaxUID = multiframe._meta.TransferSyntaxUID.Value[0];
  const sourceImageIds = findSourceImageIds(multiframe, referencedImageIds, metadataProvider, tolerance);
  if (sourceImageIds.length > 0 && !sourceImageIds.some(Boolean)) {
    throw new Error('None of the SEG frames could be matched to an image in the referenced series. Aborting segmentation loading.');
  }
  const fastResult = await loadPackedBinarySegmentation({
    multiframe,
    transferSyntaxUID: TransferSyntaxUID,
    referencedImageIds,
    metadataProvider,
    validOrientations,
    tolerance,
    sourceImageIds
  });
  if (fastResult) {
    return { ...fastResult, segMetadata };
  }
  let pixelData;
  let pixelDataChunks;
  if (TransferSyntaxUID === '1.2.840.10008.1.2.5') {
    const rleEncodedFrames = Array.isArray(multiframe.PixelData) ? multiframe.PixelData : [multiframe.PixelData];
    pixelData = decode(rleEncodedFrames, multiframe.Rows, multiframe.Columns);
    if (multiframe.BitsStored === 1) {
      console.warn('No implementation for rle + bit packing.');
      return;
    }
    pixelDataChunks = [pixelData];
  } else {
    pixelDataChunks = unpackPixelData(multiframe, {
      maxBytesPerChunk
    });
    if (!pixelDataChunks) {
      throw new Error('Fractional segmentations are not yet supported');
    }
  }
  // OHIF-AI: SEG frames with no orientation lie on the source pixel grid (PS3.3 A.51.5.1).
  const hasOrientation = multiframe.SharedFunctionalGroupsSequence.PlaneOrientationSequence || multiframe.PerFrameFunctionalGroupsSequence[0].PlaneOrientationSequence;
  const orientation = !hasOrientation ? 'Planar' : checkOrientation(multiframe, validOrientations, [imagePlaneModule?.rows ?? multiframe.Rows, imagePlaneModule?.columns ?? multiframe.Columns, referencedImageIds.length], tolerance);
  let insertFunction;
  switch (orientation) {
    case 'Planar':
      insertFunction = insertPixelDataPlanar;
      break;
    case 'Perpendicular':
      throw new Error('Segmentations orthogonal to the acquisition plane of the source data are not yet supported.');
    case 'Oblique':
      throw new Error('Segmentations oblique to the acquisition plane of the source data are not yet supported.');
  }
  const segmentsOnFrame = [];
  const imageIdMaps = {
    indices: {},
    metadata: {}
  };
  const labelMapImages = [];
  for (let i = 0; i < referencedImageIds.length; i++) {
    const referenceImageId = referencedImageIds[i];
    imageIdMaps.indices[referenceImageId] = i;
    imageIdMaps.metadata[referenceImageId] = metadataProvider.get('instance', referenceImageId);
    const labelMapImage = imageLoader.createAndCacheDerivedLabelmapImage(referenceImageId);
    labelMapImages.push(labelMapImage);
  }
  const segmentsPixelIndices = new Map();
  const _await$insertFunction = await insertFunction({
      segmentsOnFrame,
      labelMapImages,
      pixelDataChunks,
      multiframe,
      referencedImageIds,
      validOrientations,
      metadataProvider,
      tolerance,
      segmentsPixelIndices,
      sourceImageIds,
      imageIdMaps,
      TypedArrayConstructor
    }),
    hasOverlappingSegments = _await$insertFunction.hasOverlappingSegments,
    arrayOfLabelMapImages = _await$insertFunction.arrayOfLabelMapImages;
  const centroidXYZ = new Map();
  if (imagePlaneModule?.rowCosines) segmentsPixelIndices.forEach((imageIdIndexBufferIndex, segmentIndex) => {
    const centroids = calculateCentroid(imageIdIndexBufferIndex, multiframe, metadataProvider, referencedImageIds);
    centroidXYZ.set(segmentIndex, centroids);
  });
  return {
    labelMapImages: arrayOfLabelMapImages,
    segMetadata,
    segmentsOnFrame,
    centroids: centroidXYZ,
    overlappingSegments: hasOverlappingSegments
  };
}
const throttledTriggerLoadProgressEvent = utilities$1.throttle(percentComplete => {
  triggerEvent(eventTarget, Events.SEGMENTATION_LOAD_PROGRESS, {
    percentComplete
  });
}, 200);
function insertPixelDataPlanar(_ref4) {
  let segmentsOnFrame = _ref4.segmentsOnFrame,
    labelMapImages = _ref4.labelMapImages,
    pixelDataChunks = _ref4.pixelDataChunks,
    multiframe = _ref4.multiframe,
    referencedImageIds = _ref4.referencedImageIds,
    validOrientations = _ref4.validOrientations,
    metadataProvider = _ref4.metadataProvider,
    tolerance = _ref4.tolerance,
    segmentsPixelIndices = _ref4.segmentsPixelIndices,
    sourceImageIds = _ref4.sourceImageIds,
    imageIdMaps = _ref4.imageIdMaps;
  const SharedFunctionalGroupsSequence = multiframe.SharedFunctionalGroupsSequence,
    PerFrameFunctionalGroupsSequence = multiframe.PerFrameFunctionalGroupsSequence,
    Rows = multiframe.Rows,
    Columns = multiframe.Columns;
  const sharedImageOrientationPatient = SharedFunctionalGroupsSequence.PlaneOrientationSequence ? SharedFunctionalGroupsSequence.PlaneOrientationSequence.ImageOrientationPatient : undefined;
  const sliceLength = Columns * Rows;
  const groupsLen = PerFrameFunctionalGroupsSequence.length;
  let overlapping = false;
  return new Promise(resolve => {
    const percentImagesPerChunk = 0.1;
    const imagesPerChunk = Math.ceil(groupsLen * percentImagesPerChunk);
    const processChunk = firstIndex => {
      for (let i = firstIndex; i < firstIndex + imagesPerChunk && i < groupsLen; i++) {
        const PerFrameFunctionalGroups = PerFrameFunctionalGroupsSequence[i];
        const ImageOrientationPatientI = sharedImageOrientationPatient || PerFrameFunctionalGroups.PlaneOrientationSequence?.ImageOrientationPatient || validOrientations[0];
        const view = readFromUnpackedChunks(pixelDataChunks, i * sliceLength, sliceLength);
        const pixelDataI2D = ndarray(view, [Rows, Columns]);
        const alignedPixelDataI = alignPixelDataWithSourceData(pixelDataI2D, ImageOrientationPatientI, validOrientations, tolerance);
        if (!alignedPixelDataI) {
          throw new Error('Individual SEG frames are out of plane with respect to the first SEG frame. ' + 'This is not yet supported. Aborting segmentation loading.');
        }
        const segmentIndex = getSegmentIndex(multiframe, i);
        if (segmentIndex === undefined) {
          throw new Error('Could not retrieve the segment index. Aborting segmentation loading.');
        }
        if (!segmentsPixelIndices.has(segmentIndex)) {
          segmentsPixelIndices.set(segmentIndex, {});
        }
        const imageId = sourceImageIds[i];
        if (!imageId) {
          // OHIF-AI: was `return`, which left the promise pending so loading never finished.
          continue;
        }
        const sourceImageMetadata = imageIdMaps.metadata[imageId];
        if (Rows !== sourceImageMetadata.Rows || Columns !== sourceImageMetadata.Columns) {
          throw new Error('Individual SEG frames have different geometry dimensions (Rows and Columns) ' + 'respect to the source image reference frame. This is not yet supported. ' + 'Aborting segmentation loading. ');
        }
        const imageIdIndex = imageIdMaps.indices[imageId];
        const labelmapImage = labelMapImages[imageIdIndex];
        const labelmap2DView = labelmapImage.getPixelData();
        const imageVoxelManager = labelmapImage.voxelManager;
        const data = alignedPixelDataI.data;
        const indexCache = [];
        for (let k = 0, len = alignedPixelDataI.data.length; k < len; ++k) {
          if (data[k]) {
            for (let x = k; x < len; ++x) {
              if (data[x]) {
                if (!overlapping && labelmap2DView[x] !== 0) {
                  overlapping = true;
                  return resolve(insertOverlappingPixelDataPlanar({
                    segmentsOnFrame,
                    labelMapImages,
                    pixelDataChunks,
                    multiframe,
                    referencedImageIds,
                    validOrientations,
                    metadataProvider,
                    tolerance,
                    segmentsPixelIndices,
                    sourceImageIds,
                    imageIdMaps
                  }));
                }
                if (imageVoxelManager) {
                  imageVoxelManager.setAtIndex(x, segmentIndex);
                } else {
                  labelmap2DView[x] = segmentIndex;
                }
                indexCache.push(x);
              }
            }
            if (!segmentsOnFrame[imageIdIndex]) {
              segmentsOnFrame[imageIdIndex] = [];
            }
            segmentsOnFrame[imageIdIndex].push(segmentIndex);
            break;
          }
        }
        const segmentIndexObject = segmentsPixelIndices.get(segmentIndex);
        segmentIndexObject[imageIdIndex] = indexCache;
        segmentsPixelIndices.set(segmentIndex, segmentIndexObject);
      }
      const percentComplete = Math.round(firstIndex / groupsLen * 100);
      throttledTriggerLoadProgressEvent(percentComplete);
      if (firstIndex < groupsLen) {
        setTimeout(() => processChunk(firstIndex + imagesPerChunk), 0);
      } else {
        resolve({
          hasOverlappingSegments: false,
          arrayOfLabelMapImages: [labelMapImages]
        });
      }
    };
    const processLabelmapChunk = firstIndex => {
      var _multiframe$SharedFun;
      const pfSeq = multiframe.PerFrameFunctionalGroupsSequence;
      const sharedPlaneOrientation = (_multiframe$SharedFun = multiframe.SharedFunctionalGroupsSequence.PlaneOrientationSequence) === null || _multiframe$SharedFun === void 0 ? void 0 : _multiframe$SharedFun.ImageOrientationPatient;
      for (let i = firstIndex; i < firstIndex + imagesPerChunk && i < groupsLen; i++) {
        const PerFrameFunctionalGroups = pfSeq[i];
        const ImageOrientationPatientI = sharedPlaneOrientation || PerFrameFunctionalGroups.PlaneOrientationSequence?.ImageOrientationPatient || validOrientations[0];
        const view = pixelDataChunks.subarray(i * sliceLength, (i + 1) * sliceLength);
        const pixelDataI2D = ndarray(view, [Rows, Columns]);
        const alignedPixelDataI = alignPixelDataWithSourceData(pixelDataI2D, ImageOrientationPatientI, validOrientations, tolerance);
        if (!alignedPixelDataI) {
          throw new Error('Individual Labelmap SEG frames are out of plane with respect to the first SEG frame. ' + 'This is not yet supported. Aborting segmentation loading.');
        }
        const imageId = sourceImageIds[i];
        if (!imageId) {
          continue;
        }
        const sourceImageMetadata = imageIdMaps.metadata[imageId];
        if (Rows !== sourceImageMetadata.Rows || Columns !== sourceImageMetadata.Columns) {
          throw new Error('Individual Labelmap SEG frames have different geometry dimensions (Rows and Columns) ' + 'respect to the source image reference frame. This is not yet supported. ' + 'Aborting segmentation loading. ');
        }
        const imageIdIndex = imageIdMaps.indices[imageId];
        const labelmapImage = labelMapImages[imageIdIndex];
        const labelmap2DView = labelmapImage.getPixelData();
        const data = alignedPixelDataI.data;
        let segmentsOnFrameArr = segmentsOnFrame[imageIdIndex];
        if (!segmentsOnFrameArr) {
          segmentsOnFrameArr = [];
          segmentsOnFrame[imageIdIndex] = segmentsOnFrameArr;
        }
        const segSet = new Set(segmentsOnFrameArr);
        for (let k = 0, len = data.length; k < len; ++k) {
          const segIdx = data[k];
          if (segIdx !== 0) {
            labelmap2DView[k] = segIdx;
            if (!segSet.has(segIdx)) {
              segmentsOnFrameArr.push(segIdx);
              segSet.add(segIdx);
            }
            if (!segmentsPixelIndices.has(segIdx)) {
              segmentsPixelIndices.set(segIdx, {});
            }
            const segmentPixelInfo = segmentsPixelIndices.get(segIdx);
            if (!segmentPixelInfo[imageIdIndex]) {
              segmentPixelInfo[imageIdIndex] = [];
            }
            segmentPixelInfo[imageIdIndex].push(k);
          }
        }
      }
      const percentComplete = Math.round(firstIndex / groupsLen * 100);
      throttledTriggerLoadProgressEvent(percentComplete);
      if (firstIndex < groupsLen) {
        setTimeout(() => processLabelmapChunk(firstIndex + imagesPerChunk), 0);
      } else {
        resolve({
          hasOverlappingSegments: false,
          arrayOfLabelMapImages: [labelMapImages]
        });
      }
    };
    if (multiframe.SegmentationType === 'LABELMAP') {
      processLabelmapChunk(0);
    } else {
      processChunk(0);
    }
  });
}
const getAlignedPixelData = _ref5 => {
  let sharedImageOrientationPatient = _ref5.sharedImageOrientationPatient,
    PerFrameFunctionalGroups = _ref5.PerFrameFunctionalGroups,
    pixelDataChunks = _ref5.pixelDataChunks,
    sequenceIndex = _ref5.sequenceIndex,
    sliceLength = _ref5.sliceLength,
    Rows = _ref5.Rows,
    Columns = _ref5.Columns,
    validOrientations = _ref5.validOrientations,
    tolerance = _ref5.tolerance;
  const ImageOrientationPatientI = sharedImageOrientationPatient || PerFrameFunctionalGroups.PlaneOrientationSequence?.ImageOrientationPatient || validOrientations[0];
  const view = readFromUnpackedChunks(pixelDataChunks, sequenceIndex * sliceLength, sliceLength);
  const pixelDataI2D = ndarray(view, [Rows, Columns]);
  const alignedPixelDataI = alignPixelDataWithSourceData(pixelDataI2D, ImageOrientationPatientI, validOrientations, tolerance);
  if (!alignedPixelDataI) {
    throw new Error('Individual SEG frames are out of plane with respect to the first SEG frame. ' + 'This is not yet supported. Aborting segmentation loading.');
  }
  return alignedPixelDataI;
};
const checkImageDimensions = _ref6 => {
  let metadataProvider = _ref6.metadataProvider,
    imageId = _ref6.imageId,
    Rows = _ref6.Rows,
    Columns = _ref6.Columns;
  const sourceImageMetadata = metadataProvider.get('instance', imageId);
  if (Rows !== sourceImageMetadata.Rows || Columns !== sourceImageMetadata.Columns) {
    throw new Error('Individual SEG frames have different geometry dimensions (Rows and Columns) ' + 'respect to the source image reference frame. This is not yet supported. ' + 'Aborting segmentation loading. ');
  }
};
const getArrayOfLabelMapImagesWithSegmentData = _ref7 => {
  let arrayOfSegmentData = _ref7.arrayOfSegmentData,
    referencedImageIds = _ref7.referencedImageIds;
  let largestArray = [];
  for (let i = 0; i < arrayOfSegmentData.length; i++) {
    const segmentData = arrayOfSegmentData[i];
    if (segmentData.length > largestArray.length) {
      largestArray = segmentData;
    }
  }
  return arrayOfSegmentData.map(arr => {
    const labelMapImages = referencedImageIds.map((referencedImageId, i) => {
      const hasEmptySegmentData = !arr[i];
      const labelMapImage = imageLoader.createAndCacheDerivedLabelmapImage(referencedImageId);
      const pixelData = labelMapImage.getPixelData();
      if (!hasEmptySegmentData) {
        for (let j = 0; j < pixelData.length; j++) {
          pixelData[j] = arr[i][j];
        }
      }
      return labelMapImage;
    }).filter(Boolean);
    return labelMapImages;
  });
};
function insertOverlappingPixelDataPlanar(_ref8) {
  let segmentsOnFrame = _ref8.segmentsOnFrame,
    labelMapImages = _ref8.labelMapImages,
    pixelDataChunks = _ref8.pixelDataChunks,
    multiframe = _ref8.multiframe,
    referencedImageIds = _ref8.referencedImageIds,
    validOrientations = _ref8.validOrientations,
    metadataProvider = _ref8.metadataProvider,
    tolerance = _ref8.tolerance,
    segmentsPixelIndices = _ref8.segmentsPixelIndices,
    sourceImageIds = _ref8.sourceImageIds,
    imageIdMaps = _ref8.imageIdMaps;
  const SharedFunctionalGroupsSequence = multiframe.SharedFunctionalGroupsSequence,
    PerFrameFunctionalGroupsSequence = multiframe.PerFrameFunctionalGroupsSequence,
    Rows = multiframe.Rows,
    Columns = multiframe.Columns;
  const sharedImageOrientationPatient = SharedFunctionalGroupsSequence.PlaneOrientationSequence ? SharedFunctionalGroupsSequence.PlaneOrientationSequence.ImageOrientationPatient : undefined;
  const sliceLength = Columns * Rows;
  const arrayOfSegmentData = getArrayOfSegmentData({
    sliceLength,
    Rows,
    Columns,
    validOrientations,
    metadataProvider,
    imageIdMaps,
    segmentsOnFrame,
    tolerance,
    pixelDataChunks,
    PerFrameFunctionalGroupsSequence,
    labelMapImages,
    sourceImageIds,
    multiframe,
    sharedImageOrientationPatient,
    segmentsPixelIndices
  });
  const arrayOfLabelMapImagesWithSegmentData = getArrayOfLabelMapImagesWithSegmentData({
    arrayOfSegmentData,
    referencedImageIds
  });
  return {
    arrayOfLabelMapImages: arrayOfLabelMapImagesWithSegmentData,
    hasOverlappingSegments: true
  };
}
const getArrayOfSegmentData = _ref9 => {
  let sliceLength = _ref9.sliceLength,
    Rows = _ref9.Rows,
    Columns = _ref9.Columns,
    validOrientations = _ref9.validOrientations,
    metadataProvider = _ref9.metadataProvider,
    imageIdMaps = _ref9.imageIdMaps,
    segmentsOnFrame = _ref9.segmentsOnFrame,
    tolerance = _ref9.tolerance,
    pixelDataChunks = _ref9.pixelDataChunks,
    PerFrameFunctionalGroupsSequence = _ref9.PerFrameFunctionalGroupsSequence,
    labelMapImages = _ref9.labelMapImages,
    sourceImageIds = _ref9.sourceImageIds,
    multiframe = _ref9.multiframe,
    sharedImageOrientationPatient = _ref9.sharedImageOrientationPatient,
    segmentsPixelIndices = _ref9.segmentsPixelIndices;
  const arrayOfSegmentData = [];
  const numberOfSegments = multiframe.SegmentSequence.length;
  for (let currentSegmentIndex = 1; currentSegmentIndex <= numberOfSegments; ++currentSegmentIndex) {
    const segmentData = getSegmentData({
      PerFrameFunctionalGroupsSequence,
      labelMapImages,
      sourceImageIds,
      multiframe,
      segmentIndex: currentSegmentIndex,
      sliceLength,
      Rows,
      Columns,
      validOrientations,
      tolerance,
      pixelDataChunks,
      sharedImageOrientationPatient,
      metadataProvider,
      imageIdMaps,
      segmentsOnFrame,
      segmentsPixelIndices
    });
    compactMergeSegmentDataWithoutInformationLoss({
      arrayOfSegmentData,
      newSegmentData: segmentData
    });
  }
  return arrayOfSegmentData;
};
const getSegmentData = _ref0 => {
  let PerFrameFunctionalGroupsSequence = _ref0.PerFrameFunctionalGroupsSequence,
    labelMapImages = _ref0.labelMapImages,
    sourceImageIds = _ref0.sourceImageIds,
    multiframe = _ref0.multiframe,
    segmentIndex = _ref0.segmentIndex,
    sliceLength = _ref0.sliceLength,
    Rows = _ref0.Rows,
    Columns = _ref0.Columns,
    validOrientations = _ref0.validOrientations,
    tolerance = _ref0.tolerance,
    pixelDataChunks = _ref0.pixelDataChunks,
    sharedImageOrientationPatient = _ref0.sharedImageOrientationPatient,
    metadataProvider = _ref0.metadataProvider,
    imageIdMaps = _ref0.imageIdMaps,
    segmentsOnFrame = _ref0.segmentsOnFrame,
    segmentsPixelIndices = _ref0.segmentsPixelIndices;
  const segmentData = [];
  for (let currentLabelMapImageIndex = 0; currentLabelMapImageIndex < labelMapImages.length; currentLabelMapImageIndex++) {
    const currentLabelMapImage = labelMapImages[currentLabelMapImageIndex];
    const referencedImageId = currentLabelMapImage.referencedImageId;
    const PerFrameFunctionalGroupsIndex = PerFrameFunctionalGroupsSequence.findIndex((_, frame) => sourceImageIds[frame] === referencedImageId && getSegmentIndex(multiframe, frame) === segmentIndex);
    if (PerFrameFunctionalGroupsIndex === -1) {
      continue;
    }
    const PerFrameFunctionalGroups = PerFrameFunctionalGroupsSequence[PerFrameFunctionalGroupsIndex];
    const alignedPixelDataI = getAlignedPixelData({
      sharedImageOrientationPatient,
      PerFrameFunctionalGroups,
      pixelDataChunks,
      sequenceIndex: PerFrameFunctionalGroupsIndex,
      sliceLength,
      Rows,
      Columns,
      validOrientations,
      tolerance
    });
    checkImageDimensions({
      metadataProvider,
      Rows,
      Columns,
      imageId: referencedImageId
    });
    const indexCache = [];
    const segmentationDataForImageId = alignedPixelDataI.data.map((pixel, pixelIndex) => {
      const pixelValue = pixel ? segmentIndex : 0;
      if (pixelValue) {
        indexCache.push(pixelIndex);
      }
      return pixel ? segmentIndex : 0;
    });
    const hasWrittenSegmentationData = indexCache.length > 0;
    if (hasWrittenSegmentationData) {
      segmentData[currentLabelMapImageIndex] = segmentationDataForImageId;
    }
    const imageIdIndex = imageIdMaps.indices[referencedImageId];
    updateSegmentsOnFrame({
      imageIdIndex,
      segmentIndex,
      segmentsOnFrame
    });
    updateSegmentsPixelIndices({
      imageIdIndex,
      segmentIndex,
      segmentsPixelIndices,
      indexCache
    });
  }
  return segmentData;
};

export { createLabelmapsFromBufferInternal, insertOverlappingPixelDataPlanar, insertPixelDataPlanar };
