import { triggerEvent, eventTarget, imageLoader, utilities as coreUtilities } from '@cornerstonejs/core';
import { utilities as utilities$1 } from '@cornerstonejs/tools';
import { data, normalizers, utilities } from 'dcmjs';
import ndarray from 'ndarray';
import checkOrientation from '../../helpers/checkOrientation.js';
import { getValidOrientations, getSegmentMetadata, unpackPixelData, calculateCentroid, readFromUnpackedChunks, alignPixelDataWithSourceData, getSegmentIndex, findReferenceSourceImageId } from '../../Cornerstone/Segmentation_4X.js';
import { compactMergeSegmentDataWithoutInformationLoss } from './compactMergeSegData.js';
import { Events } from '../../enums/Events.js';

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
const extractInfoFromPerFrameFunctionalGroups = _ref3 => {
  let PerFrameFunctionalGroups = _ref3.PerFrameFunctionalGroups,
    sequenceIndex = _ref3.sequenceIndex,
    sopUIDImageIdIndexMap = _ref3.sopUIDImageIdIndexMap,
    multiframe = _ref3.multiframe;
  const referencedSOPInstanceUid = PerFrameFunctionalGroups.DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPInstanceUID;
  const referencedImageId = sopUIDImageIdIndexMap[referencedSOPInstanceUid];
  const segmentIndex = getSegmentIndex(multiframe, sequenceIndex);
  return {
    referencedSOPInstanceUid,
    referencedImageId,
    segmentIndex
  };
};

const RLE_LOSSLESS = '1.2.840.10008.1.2.5';

// OHIF-AI: fast path for the common DICOM-SEG layout: uncompressed 1-bit BINARY frames in the source
// images' own orientation. Returns null for anything else, and the original loader below handles it.
//
// Same output as the original loader (same layers, same voxels), but it reads the packed bits
// directly, skipping empty bytes, instead of expanding every frame to one byte per voxel; it indexes
// the frames once instead of searching them for every segment/slice pair; and it packs overlapping
// segments into layers in a single pass instead of restarting when it meets the first overlap.
//
// Centroids differ in two cases, both on purpose: non-square images (the original divides by Rows
// where it needs Columns) and segments without voxels (the original returns NaN; omitted here).
async function loadPackedBinarySegmentation({ multiframe, transferSyntaxUID, referencedImageIds, metadataProvider, validOrientations, tolerance }) {
  const { Rows, Columns, SegmentationType, SegmentSequence, SharedFunctionalGroupsSequence, PerFrameFunctionalGroupsSequence } = multiframe;
  const sliceLength = Rows * Columns;
  // Frames are packed back to back, so they only start on a byte boundary when this divides by 8.
  if (SegmentationType !== 'BINARY' || transferSyntaxUID === RLE_LOSSLESS || sliceLength % 8 !== 0 || !Array.isArray(PerFrameFunctionalGroupsSequence)) {
    return null;
  }
  const frameBytes = sliceLength / 8;
  const frameCount = PerFrameFunctionalGroupsSequence.length;
  const packed = new Uint8Array(Array.isArray(multiframe.PixelData) ? multiframe.PixelData[0] : multiframe.PixelData);
  if (packed.length < frameCount * frameBytes) {
    return null;
  }

  // Pass 1: index frames by segment and slice. Nothing is allocated in the cache until this succeeds.
  const segmentCount = Array.isArray(SegmentSequence) ? SegmentSequence.length : 1;
  const sopUIDImageIdIndexMap = {};
  const imageIdIndices = new Map();
  referencedImageIds.forEach((imageId, i) => {
    sopUIDImageIdIndexMap[metadataProvider.get('generalImageModule', imageId).sopInstanceUID] = imageId;
    imageIdIndices.set(imageId, i);
  });
  const sharedOrientation = SharedFunctionalGroupsSequence.PlaneOrientationSequence?.ImageOrientationPatient;
  const framesBySegment = Array.from({ length: segmentCount + 1 }, () => new Map());
  let placedFrames = 0;
  for (let frame = 0; frame < frameCount; frame++) {
    const orientation = sharedOrientation || PerFrameFunctionalGroupsSequence[frame].PlaneOrientationSequence?.ImageOrientationPatient;
    const segmentIndex = getSegmentIndex(multiframe, frame);
    if (!orientation || !coreUtilities.isEqual(orientation, validOrientations[0], tolerance) || !(segmentIndex >= 1 && segmentIndex <= segmentCount)) {
      return null;
    }
    const imageId = findReferenceSourceImageId(multiframe, frame, referencedImageIds, metadataProvider, tolerance, sopUIDImageIdIndexMap);
    if (!imageId) {
      console.warn("Image not present in stack, can't import frame : " + frame + '.');
      continue;
    }
    const imageIndex = imageIdIndices.get(imageId);
    const sourceImage = metadataProvider.get('instance', imageId);
    // Two frames for the same segment and slice are ambiguous: leave them to the original loader.
    if (imageIndex === undefined || Rows !== sourceImage?.Rows || Columns !== sourceImage?.Columns || framesBySegment[segmentIndex].has(imageIndex)) {
      return null;
    }
    framesBySegment[segmentIndex].set(imageIndex, frame * frameBytes);
    placedFrames++;
  }
  if (frameCount > 0 && placedFrames === 0) {
    throw new Error('None of the SEG frames match an image in the referenced series. Aborting segmentation loading.');
  }

  // Pass 2: put each segment in the first layer it does not overlap, and write its voxels there.
  const layers = [];
  const segmentsOnFrame = [];
  const centroids = new Map();
  for (let segmentIndex = 1; segmentIndex <= segmentCount; segmentIndex++) {
    const frames = [];
    for (const [imageIndex, offset] of framesBySegment[segmentIndex]) {
      const bits = packed.subarray(offset, offset + frameBytes);
      if (bits.some(byte => byte !== 0)) {
        frames.push({ imageIndex, bits });
      }
    }
    let layer = layers.find(({ occupied }) => !frames.some(({ imageIndex, bits }) => {
      const taken = occupied[imageIndex];
      return taken && bits.some((byte, i) => (byte & taken[i]) !== 0);
    }));
    if (!layer) {
      layer = {
        images: referencedImageIds.map(imageId => imageLoader.createAndCacheDerivedLabelmapImage(imageId)),
        occupied: []
      };
      layers.push(layer);
    }

    const total = { count: 0, x: 0, y: 0, z: 0, world: [0, 0, 0] };
    for (const { imageIndex, bits } of frames) {
      const taken = layer.occupied[imageIndex];
      layer.occupied[imageIndex] = taken ? bits.map((byte, i) => byte | taken[i]) : bits;
      (segmentsOnFrame[imageIndex] ||= []).push(segmentIndex);

      const sums = writePackedFrame(bits, layer.images[imageIndex].getPixelData(), segmentIndex, Columns);
      const plane = metadataProvider.get('imagePlaneModule', referencedImageIds[imageIndex]);
      if (!plane) {
        continue;
      }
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
  return {
    labelMapImages: layers.map(({ images }) => images),
    segmentsOnFrame,
    centroids,
    overlappingSegments: layers.length > 1
  };
}

// Writes `value` for every set bit (least significant bit first) and returns the voxel count and the
// column/row sums needed for the centroid.
function writePackedFrame(bits, target, value, Columns) {
  let count = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < bits.length; i++) {
    const byte = bits[i];
    if (byte === 0) {
      continue;
    }
    for (let bit = 0, index = i * 8; bit < 8; bit++, index++) {
      if (byte >> bit & 1) {
        target[index] = value;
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
  const ImageOrientationPatient = Array.isArray(imagePlaneModule.rowCosines) ? [...imagePlaneModule.rowCosines, ...imagePlaneModule.columnCosines] : [imagePlaneModule.rowCosines.x, imagePlaneModule.rowCosines.y, imagePlaneModule.rowCosines.z, imagePlaneModule.columnCosines.x, imagePlaneModule.columnCosines.y, imagePlaneModule.columnCosines.z];
  const validOrientations = getValidOrientations(ImageOrientationPatient);
  const segMetadata = getSegmentMetadata(multiframe, SeriesInstanceUID);
  const TransferSyntaxUID = multiframe._meta.TransferSyntaxUID.Value[0];
  const fastResult = await loadPackedBinarySegmentation({
    multiframe,
    transferSyntaxUID: TransferSyntaxUID,
    referencedImageIds,
    metadataProvider,
    validOrientations,
    tolerance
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
  const orientation = checkOrientation(multiframe, validOrientations, [imagePlaneModule.rows, imagePlaneModule.columns, referencedImageIds.length], tolerance);
  const sopUIDImageIdIndexMap = referencedImageIds.reduce((acc, imageId) => {
    const _metadataProvider$get = metadataProvider.get('generalImageModule', imageId),
      sopInstanceUID = _metadataProvider$get.sopInstanceUID;
    acc[sopInstanceUID] = imageId;
    return acc;
  }, {});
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
      sopUIDImageIdIndexMap,
      imageIdMaps,
      TypedArrayConstructor
    }),
    hasOverlappingSegments = _await$insertFunction.hasOverlappingSegments,
    arrayOfLabelMapImages = _await$insertFunction.arrayOfLabelMapImages;
  const centroidXYZ = new Map();
  segmentsPixelIndices.forEach((imageIdIndexBufferIndex, segmentIndex) => {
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
    sopUIDImageIdIndexMap = _ref4.sopUIDImageIdIndexMap,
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
        const ImageOrientationPatientI = sharedImageOrientationPatient || PerFrameFunctionalGroups.PlaneOrientationSequence.ImageOrientationPatient;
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
        const imageId = findReferenceSourceImageId(multiframe, i, referencedImageIds, metadataProvider, tolerance, sopUIDImageIdIndexMap);
        if (!imageId) {
          console.warn("Image not present in stack, can't import frame : " + i + '.');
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
                    sopUIDImageIdIndexMap,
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
        const ImageOrientationPatientI = sharedPlaneOrientation || PerFrameFunctionalGroups.PlaneOrientationSequence.ImageOrientationPatient;
        const view = pixelDataChunks.subarray(i * sliceLength, (i + 1) * sliceLength);
        const pixelDataI2D = ndarray(view, [Rows, Columns]);
        const alignedPixelDataI = alignPixelDataWithSourceData(pixelDataI2D, ImageOrientationPatientI, validOrientations, tolerance);
        if (!alignedPixelDataI) {
          throw new Error('Individual Labelmap SEG frames are out of plane with respect to the first SEG frame. ' + 'This is not yet supported. Aborting segmentation loading.');
        }
        const imageId = findReferenceSourceImageId(multiframe, i, referencedImageIds, metadataProvider, tolerance, sopUIDImageIdIndexMap);
        if (!imageId) {
          console.warn("Image not present in stack, can't import frame : ".concat(i, "."));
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
  const ImageOrientationPatientI = sharedImageOrientationPatient || PerFrameFunctionalGroups.PlaneOrientationSequence.ImageOrientationPatient;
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
    sopUIDImageIdIndexMap = _ref8.sopUIDImageIdIndexMap,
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
    sopUIDImageIdIndexMap,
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
    sopUIDImageIdIndexMap = _ref9.sopUIDImageIdIndexMap,
    multiframe = _ref9.multiframe,
    sharedImageOrientationPatient = _ref9.sharedImageOrientationPatient,
    segmentsPixelIndices = _ref9.segmentsPixelIndices;
  const arrayOfSegmentData = [];
  const numberOfSegments = multiframe.SegmentSequence.length;
  for (let currentSegmentIndex = 1; currentSegmentIndex <= numberOfSegments; ++currentSegmentIndex) {
    const segmentData = getSegmentData({
      PerFrameFunctionalGroupsSequence,
      labelMapImages,
      sopUIDImageIdIndexMap,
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
    sopUIDImageIdIndexMap = _ref0.sopUIDImageIdIndexMap,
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
    const PerFrameFunctionalGroupsIndex = PerFrameFunctionalGroupsSequence.findIndex((PerFrameFunctionalGroups, currentSequenceIndex) => {
      const _extractInfoFromPerFr = extractInfoFromPerFrameFunctionalGroups({
          PerFrameFunctionalGroups,
          sequenceIndex: currentSequenceIndex,
          sopUIDImageIdIndexMap,
          multiframe
        }),
        groupsSegmentIndex = _extractInfoFromPerFr.segmentIndex,
        groupsReferenceImageId = _extractInfoFromPerFr.referencedImageId;
      const isCorrectPerFrameFunctionalGroup = groupsSegmentIndex === segmentIndex && groupsReferenceImageId === currentLabelMapImage.referencedImageId;
      return isCorrectPerFrameFunctionalGroup;
    });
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
