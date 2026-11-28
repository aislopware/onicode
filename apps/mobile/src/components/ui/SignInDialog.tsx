import {
  Alert as AlertView,
  Button,
  SecureField,
  Spacer,
  Text,
  TextField,
  useNativeState,
} from "@expo/ui/swift-ui";
import {
  accessibilityHidden,
  autocorrectionDisabled,
  textContentType,
  textInputAutocapitalization,
} from "@expo/ui/swift-ui/modifiers";
import { useGT } from "gt-react-native";

import type { SignInDialogProps } from "./Dialog.types";
import { NativeThemeHost } from "./NativeThemeHost";

/**
 * Shown while mounted, so it closes as soon as its owner stops asking, which `Alert.prompt`
 * cannot. An alert's buttons are its only way out, so nothing else answers it.
 */
export function SignInDialog(props: SignInDialogProps) {
  const gt = useGT();
  const username = useNativeState("");
  const password = useNativeState("");
  return (
    <NativeThemeHost style={{ position: "absolute", width: 0, height: 0 }}>
      <AlertView title={props.title} isPresented>
        <AlertView.Trigger>
          <Spacer modifiers={[accessibilityHidden()]} />
        </AlertView.Trigger>
        <AlertView.Actions>
          <TextField
            text={username}
            placeholder={gt("Username")}
            modifiers={[
              textContentType("username"),
              textInputAutocapitalization("never"),
              autocorrectionDisabled(),
            ]}
          />
          <SecureField
            text={password}
            placeholder={gt("Password")}
            modifiers={[textContentType("password")]}
          />
          <Button label={gt("Cancel")} role="cancel" onPress={props.onCancel} />
          <Button
            label={gt("Sign in")}
            onPress={() => props.onSignIn(username.get(), password.get())}
          />
        </AlertView.Actions>
        {props.message ? (
          <AlertView.Message>
            <Text>{props.message}</Text>
          </AlertView.Message>
        ) : null}
      </AlertView>
    </NativeThemeHost>
  );
}
