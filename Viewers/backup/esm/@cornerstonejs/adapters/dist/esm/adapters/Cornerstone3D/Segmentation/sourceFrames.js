// OHIF-AI: matches DICOM-SEG frames to source images. Not a stock file: it replaces
// findReferenceSourceImageId, which keeps one imageId per SOP instance and so cannot tell the frames
// of a multi-frame source apart. Based on cornerstone3D #3165; drop it once past that version.
import { utilities } from '@cornerstonejs/core';

const first = item => Array.isArray(item) ? item[0] : item;

// The 1-based frame number in an imageId (`/frames/N` or `&frame=N`), or undefined.
function getFrameNumber(imageId) {
  const match = /\/frames\/(\d+)|[?&]frame=(\d+)/.exec(imageId);
  return match ? Number(match[1] ?? match[2]) : undefined;
}

// Returns the source imageId of every SEG frame, undefined where it cannot be determined.
//
// Rules, in order:
//   1. The frame's own DerivationImageSequence reference.
//   2. The top-level SourceImageSequence, if it has exactly one item per SEG frame.
//   3. Geometry: the source image at the frame's PlanePositionSequence.
//   4. A reference shared by all frames (shared functional group, or a single top-level item).
// A reference to a multi-frame source without a usable frame number does not identify an image, so
// it falls through to geometry. Upstream then falls back to the source's first frame; here the SEG
// frame is left out instead, because a mask on the wrong slice is worse than a missing one.
function findSourceImageIds(multiframe, referencedImageIds, metadataProvider, tolerance) {
  const { PerFrameFunctionalGroupsSequence, SharedFunctionalGroupsSequence, SourceImageSequence, FrameOfReferenceUID } = multiframe;
  const frameCount = PerFrameFunctionalGroupsSequence.length;
  const warnings = new Set();

  const images = referencedImageIds.map(imageId => {
    const instance = metadataProvider.get('instance', imageId);
    return {
      imageId,
      sopInstanceUID: metadataProvider.get('generalImageModule', imageId)?.sopInstanceUID,
      seriesInstanceUID: instance?.SeriesInstanceUID,
      frameOfReferenceUID: instance?.FrameOfReferenceUID,
      position: instance?.ImagePositionPatient?.length === 3 ? Array.from(instance.ImagePositionPatient, Number) : undefined,
      isMultiframe: instance?.NumberOfFrames > 1
    };
  });
  const imagesByInstance = new Map();
  images.forEach(image => {
    const siblings = imagesByInstance.get(image.sopInstanceUID);
    siblings ? siblings.push(image) : imagesByInstance.set(image.sopInstanceUID, [image]);
  });

  const isAt = (image, position) => image.position && utilities.isEqual(image.position, position, tolerance);

  const fromReference = (item, position) => {
    const siblings = item && imagesByInstance.get(item.ReferencedSOPInstanceUID);
    if (!siblings) {
      return undefined;
    }
    if (!siblings[0].isMultiframe && siblings.length === 1) {
      return siblings[0].imageId;
    }
    const frameNumber = Number(first(item.ReferencedFrameNumber));
    const image = siblings.find(({ imageId }) => getFrameNumber(imageId) === frameNumber);
    if (image?.position && position && !isAt(image, position)) {
      // Earlier OHIF-AI exports wrote a wrong frame number but the right position.
      const atPosition = siblings.filter(sibling => isAt(sibling, position));
      if (atPosition.length === 1) {
        warnings.add('Some SEG frames reference a source frame at a different position. Using the position.');
        return atPosition[0].imageId;
      }
    }
    return image?.imageId;
  };

  const referencedSeriesUID = first(multiframe.ReferencedSeriesSequence)?.SeriesInstanceUID;
  const fromGeometry = position => position && referencedSeriesUID ? images.find(image => image.seriesInstanceUID === referencedSeriesUID && image.frameOfReferenceUID === FrameOfReferenceUID && isAt(image, position))?.imageId : undefined;

  // One item applies to every frame; several only map to the frames if there is one for each.
  const itemForFrame = (items, frame) => !Array.isArray(items) || items.length === 1 ? first(items) : items.length === frameCount ? items[frame] : undefined;
  const sharedItems = first(first(SharedFunctionalGroupsSequence)?.DerivationImageSequence)?.SourceImageSequence;

  const sourceImageIds = PerFrameFunctionalGroupsSequence.map((group, frame) => {
    const position = first(group.PlanePositionSequence)?.ImagePositionPatient?.map(Number);
    const ownItem = first(first(group.DerivationImageSequence)?.SourceImageSequence);
    const topLevelItem = group.DerivationImageSequence ? undefined : itemForFrame(SourceImageSequence, frame);
    const isPerFrame = SourceImageSequence?.length === frameCount;
    return fromReference(ownItem, position) ??
      (isPerFrame ? fromReference(topLevelItem, position) : undefined) ??
      fromGeometry(position) ??
      fromReference(itemForFrame(sharedItems, frame), position) ??
      fromReference(topLevelItem, position);
  });

  const missing = sourceImageIds.filter(imageId => !imageId).length;
  if (missing > 0) {
    warnings.add(`${missing} of ${frameCount} SEG frames could not be matched to an image in the series and were not loaded.`);
  }
  warnings.forEach(message => console.warn(message));
  return sourceImageIds;
}

export { findSourceImageIds, getFrameNumber };
