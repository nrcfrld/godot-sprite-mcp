extends SceneTree
## Loads a composed character GLB (already imported) and checks it is a playable rigged model.
## godot --headless --path <project> --script res://verify_character.gd -- res://<name>.glb <animation>
## Prints one line `CHARACTER_RESULT {json}`; exits 1 if a check fails.

func _initialize() -> void:
	call_deferred("run")


func find(node: Node, type: String) -> Array:
	var out := []
	if node.is_class(type):
		out.append(node)
	for child in node.get_children():
		out.append_array(find(child, type))
	return out


func run() -> void:
	var args := OS.get_cmdline_user_args()
	var path: String = args[0]
	var clip: String = args[1] if args.size() > 1 else "Walking_A"
	var result := {"path": path, "ok": false}
	var packed := load(path) as PackedScene
	if packed == null:
		result["error"] = "GLB did not import as a scene"
		return finish(result)
	var root := packed.instantiate()
	get_root().add_child(root)
	var skeletons := find(root, "Skeleton3D")
	var meshes := find(root, "MeshInstance3D")
	var players := find(root, "AnimationPlayer")
	result["skeletons"] = skeletons.size()
	result["meshes"] = meshes.size()
	if skeletons.is_empty() or players.is_empty():
		result["error"] = "missing Skeleton3D or AnimationPlayer"
		return finish(result)
	var skeleton: Skeleton3D = skeletons[0]
	var player: AnimationPlayer = players[0]
	result["bones"] = skeleton.get_bone_count()
	var names := player.get_animation_list()
	result["animations"] = names.size()
	result["has_clip"] = player.has_animation(clip)
	var skinned := 0
	for m in meshes:
		if (m as MeshInstance3D).skin != null:
			skinned += 1
	result["skinned_meshes"] = skinned
	if not player.has_animation(clip):
		result["error"] = "animation %s not found" % clip
		return finish(result)
	# Play the clip and confirm it actually moves the skeleton (largest change over all bones).
	player.play(clip)
	player.seek(0.0, true)
	var start := []
	var start_pos := []
	for bone in skeleton.get_bone_count():
		start.append(skeleton.get_bone_pose_rotation(bone))
		start_pos.append(skeleton.get_bone_pose_position(bone))
	# Sample the whole clip: a subtle idle can peak anywhere, not only halfway.
	var length := player.get_animation(clip).length
	var moved := 0.0
	var moved_bone := ""
	var shifted := 0.0
	for step in range(1, 11):
		player.seek(length * step / 10.0, true)
		for bone in skeleton.get_bone_count():
			shifted = max(shifted, (start_pos[bone] as Vector3).distance_to(skeleton.get_bone_pose_position(bone)))
			var angle := rad_to_deg((start[bone] as Quaternion).angle_to(skeleton.get_bone_pose_rotation(bone)))
			if angle > moved:
				moved = angle
				moved_bone = skeleton.get_bone_name(bone)
	result["max_bone_rotation_deg"] = moved
	result["most_moved_bone"] = moved_bone
	result["max_bone_shift"] = shifted
	# Moving = some bone rotates more than 1 degree or shifts (e.g. an idle bob) by over 1 mm.
	result["ok"] = result["bones"] >= 7 and skinned > 0 and (moved > 1.0 or shifted > 0.001)
	finish(result)


func finish(result: Dictionary) -> void:
	print("CHARACTER_RESULT ", JSON.stringify(result))
	quit(0 if result.get("ok", false) else 1)
