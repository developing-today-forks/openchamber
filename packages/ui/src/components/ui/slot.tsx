import * as React from "react";

type PropValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | ((...args: ReadonlyArray<PropValue>) => void)
  | ReadonlyArray<PropValue>
  | { [key: string]: PropValue }
  | null
  | undefined;

type PropsRecord = Record<string, PropValue>;

function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>) {
  return (value: T) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") {
        ref(value);
        continue;
      }
      // SAFETY: the typeof check above excluded the callable case, so a
      // non-function ref is a ref object with a writable current property.
      const refObject = ref as React.MutableRefObject<T | null>;
      refObject.current = value;
    }
  };
}

function mergeProps(childProps: PropsRecord, slotProps: PropsRecord) {
  const merged = { ...slotProps, ...childProps };
  for (const [key, childValue] of Object.entries(childProps)) {
    const slotValue = slotProps[key];
    if (/^on[A-Z]/.test(key) && typeof slotValue === "function" && typeof childValue === "function") {
      merged[key] = (...args: ReadonlyArray<PropValue>) => {
        childValue(...args);
        slotValue(...args);
      };
    } else if (key === "className" && typeof slotValue === "string" && typeof childValue === "string") {
      merged[key] = `${childValue} ${slotValue}`;
    } else if (key === "style" && typeof slotValue === "object" && typeof childValue === "object") {
      merged[key] = { ...childValue, ...slotValue };
    }
  }
  return merged;
}

interface SlotProps extends React.HTMLAttributes<HTMLElement> {
  children?: React.ReactNode;
}

export const Slot = React.forwardRef<HTMLElement, SlotProps>(function Slot(
  { children, ...slotProps },
  ref,
) {
  if (!React.isValidElement(children)) return null;
  // SAFETY: isValidElement just established that children is a single React
  // element, whose props are a string-keyed record of prop values.
  const child = children as React.ReactElement<PropsRecord>;
  // SAFETY: slotProps is the rest of this component's own SlotProps, a
  // string-keyed record of the same prop values by construction.
  const slotRecord = slotProps as PropsRecord;
  const merged = mergeProps(child.props, slotRecord);
  // SAFETY: a React element carries its ref beside its props; the element
  // shape above is the props view, so the ref is read through the element's
  // full shape here.
  const childRef = (child as React.ReactElement<PropsRecord> & { ref?: React.Ref<unknown> }).ref;
  // SAFETY: the composed ref callback accepts the child's instance, which
  // the forwardRef ref for this component is equally prepared to receive.
  merged.ref = mergeRefs(ref as React.Ref<unknown>, childRef);
  return React.cloneElement(child, merged);
});
