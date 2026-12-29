import _defineProperty from '@babel/runtime/helpers/defineProperty';
import { normalizers, derivations } from 'dcmjs';
import { Enums } from '@cornerstonejs/core';
import { fillSegmentation } from '../../Cornerstone/Segmentation_4X.js';
import { getFrameNumber } from './sourceFrames.js';

function ownKeys(e, r) { var t = Object.keys(e); if (Object.getOwnPropertySymbols) { var o = Object.getOwnPropertySymbols(e); r && (o = o.filter(function (r) { return Object.getOwnPropertyDescriptor(e, r).enumerable; })), t.push.apply(t, o); } return t; }
function _objectSpread(e) { for (var r = 1; r < arguments.length; r++) { var t = null != arguments[r] ? arguments[r] : {}; r % 2 ? ownKeys(Object(t), !0).forEach(function (r) { _defineProperty(e, r, t[r]); }) : Object.getOwnPropertyDescriptors ? Object.defineProperties(e, Object.getOwnPropertyDescriptors(t)) : ownKeys(Object(t)).forEach(function (r) { Object.defineProperty(e, r, Object.getOwnPropertyDescriptor(t, r)); }); } return e; }
const MetadataModules = Enums.MetadataModules;
const SEGImageNormalizer = normalizers.SEGImageNormalizer;
const SegmentationDerivation = derivations.Segmentation;
function generateSegmentation(images, labelmaps, metadata) {
  let options = arguments.length > 3 && arguments[3] !== undefined ? arguments[3] : {};
  const { segmentation, sortedImageIds } = _createMultiframeSegmentationFromReferencedImages(images, metadata, options);
  const segmentationResult = fillSegmentation(segmentation, labelmaps, options);
  _setReferencedFrameNumbers(segmentationResult.dataset, sortedImageIds, metadata);
  const predecessorImageId = options === null || options === void 0 ? void 0 : options.predecessorImageId;
  if (predecessorImageId) {
    const predecessor = metadata.get(MetadataModules.PREDECESSOR_SEQUENCE, predecessorImageId);
    Object.assign(segmentationResult, predecessor);
  }
  return segmentationResult;
}
// OHIF-AI: dcmjs writes a frame's position in its own sorted stack as ReferencedFrameNumber, and
// decides whether to write one from the SOP class alone. For a multi-frame source whose frames are
// not already in that order, the masks then came back on the wrong slices. Write the source's real
// frame number, and none for a single-frame instance.
function _setReferencedFrameNumbers(dataset, sortedImageIds, metadata) {
  const first = item => Array.isArray(item) ? item[0] : item;
  dataset.PerFrameFunctionalGroupsSequence.forEach(frame => {
    // [segment number, 1-based position in the sorted stack], as written by dcmjs.
    const position = first(frame.FrameContentSequence).DimensionIndexValues[1];
    const sourceImage = first(first(frame.DerivationImageSequence).SourceImageSequence);
    const imageId = sortedImageIds[position - 1];
    const isMultiframe = imageId && metadata.get('instance', imageId)?.NumberOfFrames > 1;
    const frameNumber = isMultiframe ? getFrameNumber(imageId) : undefined;
    if (frameNumber) {
      sourceImage.ReferencedFrameNumber = frameNumber;
    } else {
      delete sourceImage.ReferencedFrameNumber;
    }
  });
}
function _createMultiframeSegmentationFromReferencedImages(images, metadata, options) {
  const studyImageId = (options === null || options === void 0 ? void 0 : options.predecessorImageId) || images[0].imageId;
  const studyData = metadata.get(MetadataModules.STUDY_DATA, studyImageId);
  // The normalizer sorts the datasets but keeps each position array, so those arrays show the order.
  const imageIdByPosition = new Map();
  const datasets = images.map(image => {
    const imageId = image.imageId;
    const seriesData = metadata.get(MetadataModules.SERIES_DATA, imageId);
    const imageData = metadata.get(MetadataModules.IMAGE_DATA, imageId);
    const ImagePositionPatient = imageData.ImagePositionPatient && [...imageData.ImagePositionPatient];
    imageIdByPosition.set(ImagePositionPatient, imageId);
    return _objectSpread(_objectSpread(_objectSpread(_objectSpread({}, studyData), seriesData), imageData), {}, {
      ImagePositionPatient,
      PixelData: image.voxelManager.getScalarData(),
      BitsAllocated: 16,
      _vrMap: {
        PixelData: 'OW'
      },
      _meta: {}
    });
  });
  const isSingleNonMultiFrame = datasets.length === 1 && !(datasets[0].NumberOfFrames > 1);
  if (isSingleNonMultiFrame) {
    datasets.push(datasets[0]);
  }
  const normalizer = new SEGImageNormalizer(datasets);
  normalizer.normalize();
  const multiframe = normalizer.dataset;
  if (!multiframe) {
    throw new Error('Failed to normalize the multiframe dataset, the data is not multi-frame.');
  }
  multiframe.SharedFunctionalGroupsSequence || (multiframe.SharedFunctionalGroupsSequence = {});
  // OHIF-AI: 5.0.13 assigned {} here unconditionally, wiping the PixelSpacing the
  // normalizer had just filled in, so every exported SEG lost its spacing.
  // Fixed upstream in cornerstone3D #2611; drop this override once past it.
  const sharedGroups = multiframe.SharedFunctionalGroupsSequence;
  sharedGroups.PixelMeasuresSequence || (sharedGroups.PixelMeasuresSequence = {});
  // OHIF hands over a scalar 1 when the source has no spacing; never write that
  // placeholder out as if it had been measured.
  const { PixelMeasuresSequence: pixelMeasures } = sharedGroups;
  if (!Array.isArray(pixelMeasures) && !(pixelMeasures.PixelSpacing?.length === 2)) {
    delete pixelMeasures.PixelSpacing;
  }
  if (isSingleNonMultiFrame) {
    // The one slice was duplicated above, so the normalizer measured a slice
    // distance of 0. Use the source's own thickness, or leave it out.
    const measures = sharedGroups.PixelMeasuresSequence;
    delete measures.SpacingBetweenSlices;
    const sliceThickness = Number(datasets[0].SliceThickness);
    if (sliceThickness > 0) {
      measures.SliceThickness = sliceThickness;
    } else {
      delete measures.SliceThickness;
    }
  }
  multiframe.PerFrameFunctionalGroupsSequence || (multiframe.PerFrameFunctionalGroupsSequence = []);
  for (let index = 0; index < images.length; index++) {
    var _multiframe$PerFrameF, _index;
    (_multiframe$PerFrameF = multiframe.PerFrameFunctionalGroupsSequence)[_index = index] || (_multiframe$PerFrameF[_index] = {
      PlanePositionSequence: {},
      PlaneOrientationSequence: {}
    });
  }
  if (isSingleNonMultiFrame) {
    multiframe.PerFrameFunctionalGroupsSequence = [multiframe.PerFrameFunctionalGroupsSequence[0]];
    multiframe.NumberOfFrames = 1;
  }
  const sortedImageIds = multiframe.PerFrameFunctionalGroupsSequence.map(frame => images.length === 1 ? images[0].imageId : imageIdByPosition.get(frame.PlanePositionSequence.ImagePositionPatient));
  return {
    segmentation: new SegmentationDerivation([multiframe], options),
    sortedImageIds
  };
}

export { generateSegmentation };
