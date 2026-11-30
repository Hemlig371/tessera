package app.tessera.personal;

import android.os.Bundle;
import android.view.WindowManager;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(WorkspaceFolderPlugin.class);
        registerPlugin(SyncSecretsPlugin.class);
        registerPlugin(SyncMailPlugin.class);
        registerPlugin(SyncLaunchPlugin.class);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE); // Hide sensitive previews in recent apps.
        super.onCreate(savedInstanceState);
        // Expose system bar insets to the WebView.
        if (!(this instanceof QuickSyncActivity)) EdgeToEdge.enable(this);
    }
}
