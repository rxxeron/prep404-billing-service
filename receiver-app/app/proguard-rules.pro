# Release build rules for the Prep404 receiver app.
# The activity and the SMS receiver are kept through the manifest, and WorkManager ships its own rules for workers.
# The upload worker is still kept by name here, because WorkManager creates it by reflection from its class name.
-keep class app.prep404.receiver.UploadWorker {
    <init>(android.content.Context, androidx.work.WorkerParameters);
}
