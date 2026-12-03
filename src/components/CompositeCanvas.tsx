import React, { useRef, useState } from 'react';
import {
  PanResponder,
  StyleSheet,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import {
  Canvas,
  Group,
  Image as SkiaImage,
  Paint,
  Rect,
  SkImage,
} from '@shopify/react-native-skia';

interface CompositeCanvasProps {
  scene: SkImage;
  subject: SkImage;
  subjectMask: SkImage;
}

interface CanvasSize {
  width: number;
  height: number;
}

interface SubjectTransform {
  x: number;
  y: number;
  scale: number;
}

interface GestureStart {
  transform: SubjectTransform;
  distance: number | null;
}

const INITIAL_TRANSFORM: SubjectTransform = { x: 0, y: 0, scale: 1 };

function coverRect(image: SkImage, size: CanvasSize) {
  const scale = Math.max(size.width / image.width(), size.height / image.height());
  const width = image.width() * scale;
  const height = image.height() * scale;
  return {
    x: (size.width - width) / 2,
    y: (size.height - height) / 2,
    width,
    height,
  };
}

function touchDistance(touches: readonly { pageX: number; pageY: number }[]) {
  if (touches.length < 2) return null;
  return Math.hypot(
    touches[0].pageX - touches[1].pageX,
    touches[0].pageY - touches[1].pageY,
  );
}

export function CompositeCanvas({ scene, subject, subjectMask }: CompositeCanvasProps) {
  const [canvasSize, setCanvasSize] = useState<CanvasSize>({ width: 0, height: 0 });
  const [transform, setTransform] = useState(INITIAL_TRANSFORM);
  const transformRef = useRef(INITIAL_TRANSFORM);
  const gestureStart = useRef<GestureStart>({
    transform: INITIAL_TRANSFORM,
    distance: null,
  });

  const responder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event) => {
      gestureStart.current = {
        transform: transformRef.current,
        distance: touchDistance(event.nativeEvent.touches),
      };
    },
    onPanResponderMove: (event, gestureState) => {
      const distance = touchDistance(event.nativeEvent.touches);
      let start = gestureStart.current;
      if (distance !== null && start.distance === null) {
        start = { transform: transformRef.current, distance };
        gestureStart.current = start;
        return;
      }
      if (distance === null && start.distance !== null) {
        gestureStart.current = { transform: transformRef.current, distance: null };
        return;
      }
      let next: SubjectTransform;

      if (distance !== null && start.distance !== null && start.distance > 0) {
        next = {
          ...start.transform,
          scale: Math.max(0.35, Math.min(3, start.transform.scale * distance / start.distance)),
        };
      } else {
        next = {
          ...start.transform,
          x: start.transform.x + gestureState.dx,
          y: start.transform.y + gestureState.dy,
        };
      }

      transformRef.current = next;
      setTransform(next);
    },
    onPanResponderRelease: () => {
      gestureStart.current = { transform: transformRef.current, distance: null };
    },
    onPanResponderTerminate: () => {
      gestureStart.current = { transform: transformRef.current, distance: null };
    },
  })).current;

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setCanvasSize((previous) => (
      previous.width === width && previous.height === height
        ? previous
        : { width, height }
    ));
  };

  const sceneRect = canvasSize.width > 0 ? coverRect(scene, canvasSize) : null;
  const subjectAspectRatio = subject.width() / subject.height();
  const subjectWidth = Math.min(canvasSize.width * 0.62, canvasSize.height * 0.48 * subjectAspectRatio);
  const subjectHeight = subjectAspectRatio > 0 ? subjectWidth / subjectAspectRatio : 0;
  const subjectCenterX = canvasSize.width / 2 + transform.x;
  const subjectCenterY = canvasSize.height * 0.64 + transform.y;
  const subjectRect = {
    x: canvasSize.width / 2 - subjectWidth / 2,
    y: canvasSize.height * 0.64 - subjectHeight / 2,
    width: subjectWidth,
    height: subjectHeight,
  };
  const subjectTransform = [
    { translateX: subjectCenterX },
    { translateY: subjectCenterY },
    { scale: transform.scale },
    { translateX: -canvasSize.width / 2 },
    { translateY: -canvasSize.height * 0.64 },
  ];

  return (
    <View style={styles.container} onLayout={onLayout} {...responder.panHandlers}>
      <Canvas style={StyleSheet.absoluteFill}>
        <Rect
          x={0}
          y={0}
          width={canvasSize.width}
          height={canvasSize.height}
          color="#111820"
        />
        {sceneRect && (
          <SkiaImage
            image={scene}
            x={sceneRect.x}
            y={sceneRect.y}
            width={sceneRect.width}
            height={sceneRect.height}
            fit="contain"
          />
        )}
        {canvasSize.width > 0 && (
          <Group transform={subjectTransform} layer>
            <SkiaImage
              image={subject}
              x={subjectRect.x}
              y={subjectRect.y}
              width={subjectRect.width}
              height={subjectRect.height}
              fit="contain"
            />
            <SkiaImage
              image={subjectMask}
              x={subjectRect.x}
              y={subjectRect.y}
              width={subjectRect.width}
              height={subjectRect.height}
              fit="fill"
            >
              <Paint blendMode="dstIn" />
            </SkiaImage>
          </Group>
        )}
      </Canvas>
    </View>
  );
}

const styles = StyleSheet.create({
  container: StyleSheet.absoluteFill,
});
