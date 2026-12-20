import { Image, type ImageAsset, type JSX, Text } from "nsh";
import {
  Button as BaseButton,
  type ButtonProps as BaseButtonProps,
  Input,
  type InputProps,
  Slider as BaseSlider,
  type SliderProps,
} from "nsh/base";

const focusRing = "focus-visible:outline-2 focus-visible:outline-ring";

const BUTTON_VARIANTS = {
  outline: "border border-border bg-background",
  ghost: "border border-transparent",
} as const;

type ButtonProps = Pick<BaseButtonProps, "testID" | "disabled" | "onPress"> & {
  label: string;
  variant?: keyof typeof BUTTON_VARIANTS;
  selected?: boolean;
};

const buttonClass = (props: ButtonProps) =>
  [
    "h-7 flex-row items-center justify-center rounded-md active:bg-muted disabled:opacity-40",
    focusRing,
    props.selected
      ? "border border-primary bg-primary/15 text-primary"
      : `${BUTTON_VARIANTS[props.variant ?? "outline"]} text-foreground enabled:hover:bg-accent`,
  ].join(" ");

export function Button(props: ButtonProps) {
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
      class={`${buttonClass(props)} px-2.5`}
    >
      <Text class="text-xs font-medium">{props.label}</Text>
    </BaseButton>
  );
}

export function IconButton(props: ButtonProps & { icon: ImageAsset; iconClass?: string }) {
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
      class={`${buttonClass(props)} w-7 flex-none`}
    >
      <Image src={props.icon} class={`size-4 tint-current ${props.iconClass ?? ""}`} />
    </BaseButton>
  );
}

/** A full-width row of a navigation list. */
export function RowButton(
  props: Pick<BaseButtonProps, "testID" | "disabled" | "onPress"> & {
    selected?: boolean;
    children?: JSX.Element;
  },
) {
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
      class={`min-w-0 flex-1 gap-0.5 rounded-md px-2 py-1 active:bg-muted ${focusRing} ${
        props.selected ? "bg-primary/10 text-primary" : "text-foreground enabled:hover:bg-accent"
      }`}
    >
      {props.children}
    </BaseButton>
  );
}

export function TextField(props: InputProps) {
  return (
    <Input
      {...props}
      class={`h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring ${props.class ?? ""}`}
    />
  );
}

export function Slider(props: SliderProps) {
  return (
    <BaseSlider
      {...props}
      trackClass="h-7 justify-center"
      indicatorClass="h-1 rounded-full bg-muted-foreground/30"
      rangeClass="rounded-full bg-primary"
      thumbClass="size-3.5 rounded-full border border-primary bg-background focus-visible:outline-2 focus-visible:outline-ring"
    />
  );
}

export function SectionTitle(props: { children?: JSX.Element }) {
  return <Text class="text-xs font-semibold text-muted-foreground">{props.children}</Text>;
}

export function Code(props: { testID?: string; children?: JSX.Element }) {
  return (
    <Text
      testID={props.testID}
      class="select-text rounded-md border border-border bg-muted p-2 font-mono text-xs text-foreground"
    >
      {props.children}
    </Text>
  );
}
