export type ConfirmDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel?: () => void;
};

export type TextInputDialogRequest = {
  readonly title: string;
  readonly message?: string;
  readonly placeholder?: string;
  readonly initialValue: string;
  readonly cancelText?: string;
  readonly confirmText: string;
  readonly onConfirm: (value: string) => void;
  readonly onCancel?: () => void;
};

/** A username and password, as a site's HTTP sign-in asks for them. */
export type SignInDialogProps = {
  readonly title: string;
  readonly message?: string;
  readonly onSignIn: (username: string, password: string) => void;
  readonly onCancel: () => void;
};
